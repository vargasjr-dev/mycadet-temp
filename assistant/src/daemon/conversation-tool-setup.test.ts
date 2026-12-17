import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { z } from "zod";

import { mockTrustContext } from "../__tests__/helpers/mock-actor-context.js";
import {
  asConversation,
  mockChannelCapabilities,
} from "../__tests__/helpers/mock-conversation.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import * as configLoader from "../config/loader.js";
import { AssistantConfigSchema } from "../config/schema.js";
import { shouldUseVirtualDesktop } from "../desktop/virtual-desktop-feature.js";
import type { ProxyApprovalRequest } from "../outbound-proxy/index.js";
import { PermissionPrompter } from "../permissions/prompter.js";
import { SecretPrompter } from "../permissions/secret-prompter.js";
import * as bindingStore from "../persistence/external-conversation-store.js";
import { CONSOLIDATION_ALLOWED_TOOLS } from "../plugins/defaults/memory/substrate/consolidation-tool-surface.js";
import * as disabledState from "../plugins/disabled-state.js";
import type { Message } from "../providers/types.js";
import {
  setBroadcastOverrideForTesting,
  setHubClientsForTesting,
} from "../runtime/assistant-event-hub.js";
import { SUBAGENT_ROLE_REGISTRY } from "../subagent/types.js";
import { ToolExecutor } from "../tools/executor.js";
import {
  __clearRegistryForTesting,
  __resetRegistryForTesting,
  getAllToolDefinitions,
  initializeTools,
  registerMcpTools,
  registerPluginTools,
  registerTool,
  registerWorkspaceTools,
} from "../tools/registry.js";
import { RiskLevel, ToolDefinition } from "../tools/tool-types.js";
import type { Tool, ToolContext, ToolExecutionResult } from "../tools/types.js";
import { uiShowTool } from "../tools/ui-surface/definitions.js";
import type { Conversation } from "./conversation.js";
import type { ChannelCapabilities } from "./conversation-assembly-types.js";
import { createSurfaceMutex } from "./conversation-surfaces.js";
import {
  canSpawnSubagentsForTurn,
  createProxyApprovalCallback,
  createResolveToolsCallback,
  createToolExecutor,
  createWireToolSurfaceRecorder,
  isRefusedInReadOnlyPass,
  resolveConversationAttribution,
  SUBAGENT_ONLY_TOOL_NAMES,
} from "./conversation-tool-setup.js";
import type { SubagentToolStats } from "./tool-setup-types.js";

/**
 * Tests for host-tool schema visibility. Host tool definitions stay stable
 * across interactive and background turns. Chrome extension remains limited
 * to host_browser because it is the only host capability it implements.
 */

// ── Module-level mocks ─────────────────────────────────────────────

// Control how many capable clients the hub reports per capability.
const mockClientCountByCapability = new Map<string, number>();
const mockClientsByCapability = new Map<
  string,
  Array<{
    clientId: string;
    capabilities: string[];
    interfaceId: string;
    actorPrincipalId?: string;
  }>
>();

setBroadcastOverrideForTesting(() => {});
setHubClientsForTesting({
  listClientsByCapability: (cap: string) => {
    const clients = mockClientsByCapability.get(cap);
    if (clients) {
      return clients;
    }
    const count = mockClientCountByCapability.get(cap) ?? 0;
    return Array.from({ length: count }, (_, i) => ({
      clientId: `mock-${cap}-client-${i}`,
      capabilities: [cap],
      interfaceId: "macos",
    }));
  },
});

const {
  ALLOWLIST_ONLY_TOOL_NAMES,
  HOST_TOOL_NAMES,
  HOST_TOOL_TO_CAPABILITY,
  isToolActiveForContext,
} = await import("./conversation-tool-setup.js");
const { registerSkillTools, unregisterSkillTools } =
  await import("../tools/registry.js");
const { finalizeTool } = await import("../tools/tool-defaults.js");

function makeCtx(
  overrides: Partial<Omit<Conversation, "channelCapabilities">> & {
    channelCapabilities?: Pick<
      ChannelCapabilities,
      "channel" | "supportsDynamicUi"
    > &
      Partial<ChannelCapabilities>;
  } = {},
): Conversation {
  const { channelCapabilities, ...rest } = overrides;
  return asConversation({
    skillProjectionState: new Map(),
    skillProjectionCache: {},
    toolsDisabledDepth: 0,
    ...rest,
    // A partial capability set is filled out to the real shape here; the
    // call sites only name the members they care about.
    ...(channelCapabilities
      ? { channelCapabilities: mockChannelCapabilities(channelCapabilities) }
      : {}),
  });
}

beforeEach(() => {
  mockClientCountByCapability.clear();
  mockClientsByCapability.clear();
});

describe("isToolActiveForContext - client OS eligibility", () => {
  test("hides a macOS-only skill tool from Windows turns", () => {
    const skillId = "client-os-test-skill";
    registerSkillTools(skillId, [
      finalizeTool({
        name: "client_os_test_tool",
        supportedClientOs: ["macos"],
      }),
    ]);

    try {
      expect(
        isToolActiveForContext(
          "client_os_test_tool",
          makeCtx({
            clientOs: "windows",
            currentTurnClientOs: "windows",
          }),
        ),
      ).toBe(false);
      expect(
        isToolActiveForContext(
          "client_os_test_tool",
          makeCtx({ clientOs: "macos", currentTurnClientOs: "macos" }),
        ),
      ).toBe(true);
    } finally {
      unregisterSkillTools(skillId);
    }
  });

  test("uses same-user target desktops for cross-client tool eligibility", () => {
    const skillId = "cross-client-os-test-skill";
    registerSkillTools(skillId, [
      finalizeTool({
        name: "computer_use_platform_test",
        supportedClientOs: ["macos"],
      }),
    ]);
    const ctx = makeCtx({
      clientOs: "web",
      currentTurnClientOs: "web",
      transportInterface: "web",
      getTurnActorPrincipalId: () => "actor-1",
    });

    try {
      mockClientsByCapability.set("host_cu", [
        {
          clientId: "mac-client",
          capabilities: ["host_cu"],
          interfaceId: "macos",
          actorPrincipalId: "actor-1",
        },
      ]);
      expect(isToolActiveForContext("computer_use_platform_test", ctx)).toBe(
        true,
      );

      mockClientsByCapability.set("host_cu", [
        {
          clientId: "windows-client",
          capabilities: ["host_cu"],
          interfaceId: "windows",
          actorPrincipalId: "actor-1",
        },
      ]);
      expect(isToolActiveForContext("computer_use_platform_test", ctx)).toBe(
        false,
      );
    } finally {
      unregisterSkillTools(skillId);
    }
  });

  test("falls back to linux client OS from the linux transport interface", () => {
    const skillId = "linux-transport-client-os-test-skill";
    registerSkillTools(skillId, [
      finalizeTool({
        name: "linux_transport_os_test_tool",
        supportedClientOs: ["linux"],
      }),
    ]);

    try {
      expect(
        isToolActiveForContext(
          "linux_transport_os_test_tool",
          makeCtx({
            transportInterface: "linux",
          }),
        ),
      ).toBe(true);
      expect(
        isToolActiveForContext(
          "linux_transport_os_test_tool",
          makeCtx({
            transportInterface: "windows",
          }),
        ),
      ).toBe(false);
    } finally {
      unregisterSkillTools(skillId);
    }
  });

  test("uses pinned client OS without falling through to live context", () => {
    const skillId = "pinned-client-os-test-skill";
    registerSkillTools(skillId, [
      finalizeTool({
        name: "client_os_pinned_test_tool",
        supportedClientOs: ["macos"],
      }),
    ]);

    try {
      expect(
        isToolActiveForContext(
          "client_os_pinned_test_tool",
          makeCtx({
            clientOs: "windows",
            currentTurnClientOs: "windows",
            toolContextPin: {
              hasNoClient: false,
              transportInterface: "macos",
              clientOs: "macos",
            },
          }),
        ),
      ).toBe(true);
      expect(
        isToolActiveForContext(
          "client_os_pinned_test_tool",
          makeCtx({
            clientOs: "macos",
            currentTurnClientOs: "macos",
            toolContextPin: {
              hasNoClient: false,
              transportInterface: "windows",
              clientOs: "windows",
            },
          }),
        ),
      ).toBe(false);
    } finally {
      unregisterSkillTools(skillId);
    }
  });
});

describe("isToolActiveForContext - Slack task_progress UI exception", () => {
  test("ui_show and ui_update are active for Slack task_progress turns", () => {
    const ctx = makeCtx({
      hasNoClient: false,
      channelCapabilities: {
        channel: "slack",
        supportsDynamicUi: false,
      },
    });

    expect(isToolActiveForContext("ui_show", ctx)).toBe(true);
    expect(isToolActiveForContext("ui_update", ctx)).toBe(true);
  });

  test("ui_dismiss stays active for Slack without dynamic UI support", () => {
    expect(
      isToolActiveForContext(
        "ui_dismiss",
        makeCtx({
          hasNoClient: false,
          channelCapabilities: {
            channel: "slack",
            supportsDynamicUi: false,
          },
        }),
      ),
    ).toBe(true);
  });

  test("Slack UI tools stay active for a clientless turn", () => {
    for (const name of ["ui_show", "ui_update", "ui_dismiss"]) {
      expect(
        isToolActiveForContext(
          name,
          makeCtx({
            hasNoClient: true,
            channelCapabilities: {
              channel: "slack",
              supportsDynamicUi: false,
            },
          }),
        ),
      ).toBe(true);
    }
  });

  test("other non-dynamic channels keep UI surface tools on the wire", () => {
    for (const name of ["ui_show", "ui_update", "ui_dismiss"]) {
      expect(
        isToolActiveForContext(
          name,
          makeCtx({
            hasNoClient: false,
            channelCapabilities: {
              channel: "telegram",
              supportsDynamicUi: false,
            },
          }),
        ),
      ).toBe(true);
    }
  });
});

describe("isToolActiveForContext — host tool capability gating", () => {
  test("host_bash is active for macOS with a connected client", () => {
    expect(
      isToolActiveForContext(
        "host_bash",
        makeCtx({ hasNoClient: false, transportInterface: "macos" }),
      ),
    ).toBe(true);
  });

  test("host_bash remains active for a background macOS turn", () => {
    expect(
      isToolActiveForContext(
        "host_bash",
        makeCtx({ hasNoClient: true, transportInterface: "macos" }),
      ),
    ).toBe(true);
  });
  test("host_file_read remains active for a background macOS turn", () => {
    expect(
      isToolActiveForContext(
        "host_file_read",
        makeCtx({ hasNoClient: true, transportInterface: "macos" }),
      ),
    ).toBe(true);
  });
  test("host_browser is active for macOS with a connected client", () => {
    // macOS supports host_browser — the proxy routes host_browser_request
    // frames to the desktop client via SSE (or via the Chrome extension
    // registry when an extension connection is present).
    expect(
      isToolActiveForContext(
        "host_browser",
        makeCtx({ hasNoClient: false, transportInterface: "macos" }),
      ),
    ).toBe(true);
  });

  test("host_browser remains active for a background macOS turn", () => {
    expect(
      isToolActiveForContext(
        "host_browser",
        makeCtx({ hasNoClient: true, transportInterface: "macos" }),
      ),
    ).toBe(true);
  });
  test("host_browser is active for chrome-extension even when hasNoClient is true", () => {
    // chrome-extension turns run with `hasNoClient: true` by design because
    // chrome-extension is not in `INTERACTIVE_INTERFACES` — it is not an
    // SSE interactive channel. The extension gates host_browser commands
    // via its own popup UI, so the hasNoClient gate must not filter
    // host_browser out for chrome-extension transports.
    expect(
      isToolActiveForContext(
        "host_browser",
        makeCtx({
          hasNoClient: true,
          transportInterface: "chrome-extension",
        }),
      ),
    ).toBe(true);
  });

  test("host_browser is active for chrome-extension when hasNoClient is false", () => {
    expect(
      isToolActiveForContext(
        "host_browser",
        makeCtx({
          hasNoClient: false,
          transportInterface: "chrome-extension",
        }),
      ),
    ).toBe(true);
  });

  test("host_bash is NOT active for chrome-extension even when hasNoClient is true", () => {
    // The per-capability check runs first and is authoritative: chrome-extension
    // only supports `host_browser`, so `host_bash` must be filtered out.
    expect(
      isToolActiveForContext(
        "host_bash",
        makeCtx({
          hasNoClient: true,
          transportInterface: "chrome-extension",
        }),
      ),
    ).toBe(false);
  });

  test("host_file_read is NOT active for chrome-extension when hasNoClient is true", () => {
    expect(
      isToolActiveForContext(
        "host_file_read",
        makeCtx({
          hasNoClient: true,
          transportInterface: "chrome-extension",
        }),
      ),
    ).toBe(false);
  });

  test("host_bash remains active without transport metadata for a connected turn", () => {
    expect(
      isToolActiveForContext(
        "host_bash",
        makeCtx({ hasNoClient: false, transportInterface: undefined }),
      ),
    ).toBe(true);
  });

  test("host_bash remains active without transport metadata for a background turn", () => {
    expect(
      isToolActiveForContext(
        "host_bash",
        makeCtx({ hasNoClient: true, transportInterface: undefined }),
      ),
    ).toBe(true);
  });
});

describe("isToolActiveForContext — cross-client exception (Phase 1: host_bash)", () => {
  test("host_bash is active for web transport when a host_bash-capable client is connected", () => {
    mockClientCountByCapability.set("host_bash", 1);
    expect(
      isToolActiveForContext(
        "host_bash",
        makeCtx({ hasNoClient: false, transportInterface: "web" }),
      ),
    ).toBe(true);
  });

  test("host_bash remains active for web when no capable client is connected", () => {
    mockClientCountByCapability.set("host_bash", 0);
    expect(
      isToolActiveForContext(
        "host_bash",
        makeCtx({ hasNoClient: false, transportInterface: "web" }),
      ),
    ).toBe(true);
  });
  test("host_file_read remains active for web without host_file clients", () => {
    mockClientCountByCapability.set("host_bash", 1);
    expect(
      isToolActiveForContext(
        "host_file_read",
        makeCtx({ hasNoClient: false, transportInterface: "web" }),
      ),
    ).toBe(true);
  });
  test("host_bash for macos transport is unaffected by the cross-client exception", () => {
    // macos natively supports host_bash via host proxy — the supportsHostProxy
    // check passes, so the cross-client branch is never reached.
    mockClientCountByCapability.set("host_bash", 0);
    expect(
      isToolActiveForContext(
        "host_bash",
        makeCtx({ hasNoClient: false, transportInterface: "macos" }),
      ),
    ).toBe(true);
  });

  test("host_bash remains active for a background macOS turn", () => {
    mockClientCountByCapability.set("host_bash", 1);
    expect(
      isToolActiveForContext(
        "host_bash",
        makeCtx({ hasNoClient: true, transportInterface: "macos" }),
      ),
    ).toBe(true);
  });
  test("host_bash is NOT active for chrome-extension even when a capable client is connected", () => {
    // Security boundary: chrome-extension only gets host_browser. The
    // cross-client exception explicitly excludes chrome-extension transport
    // regardless of how many host_bash-capable clients are in the hub.
    mockClientCountByCapability.set("host_bash", 1);
    expect(
      isToolActiveForContext(
        "host_bash",
        makeCtx({ hasNoClient: false, transportInterface: "chrome-extension" }),
      ),
    ).toBe(false);
  });

  test("host_bash remains active for a background web turn", () => {
    mockClientCountByCapability.set("host_bash", 1);
    expect(
      isToolActiveForContext(
        "host_bash",
        makeCtx({ hasNoClient: true, transportInterface: "web" }),
      ),
    ).toBe(true);
  });
});

describe("isToolActiveForContext — cross-client exposure for host_file_*", () => {
  const HOST_FILE_TOOLS = [
    "host_file_read",
    "host_file_write",
    "host_file_edit",
    "host_file_transfer",
  ] as const;

  for (const tool of HOST_FILE_TOOLS) {
    test(`${tool} is exposed for web transport when a host_file client is connected`, () => {
      mockClientCountByCapability.set("host_file", 1);
      expect(
        isToolActiveForContext(
          tool,
          makeCtx({ hasNoClient: false, transportInterface: "web" }),
        ),
      ).toBe(true);
    });

    test(`${tool} remains active for web when no host_file client is connected`, () => {
      mockClientCountByCapability.set("host_file", 0);
      expect(
        isToolActiveForContext(
          tool,
          makeCtx({ hasNoClient: false, transportInterface: "web" }),
        ),
      ).toBe(true);
    });

    test(`${tool} is NOT exposed for chrome-extension (security boundary)`, () => {
      mockClientCountByCapability.set("host_file", 1);
      expect(
        isToolActiveForContext(
          tool,
          makeCtx({
            hasNoClient: true,
            transportInterface: "chrome-extension",
          }),
        ),
      ).toBe(false);
    });

    test(`${tool} remains active for a background web turn`, () => {
      mockClientCountByCapability.set("host_file", 1);
      expect(
        isToolActiveForContext(
          tool,
          makeCtx({ hasNoClient: true, transportInterface: "web" }),
        ),
      ).toBe(true);
    });
  }

  test("host_file_transfer does not depend on the live host_file roster", () => {
    mockClientCountByCapability.set("host_file", 0);
    expect(
      isToolActiveForContext(
        "host_file_transfer",
        makeCtx({ hasNoClient: false, transportInterface: "web" }),
      ),
    ).toBe(true);
  });
});

describe("isToolActiveForContext — cross-client exposure for host_browser", () => {
  // host_browser cross-client routing was shipped in PR #27489 (host-
  // browser-via-macos-host-proxy); LLM-exposure for non-host-proxy
  // transports is added by including "host_browser" in
  // CROSS_CLIENT_EXPOSED_CAPABILITIES. Web and iOS turns can now drive a
  // connected macOS or chrome-extension client via the event hub.
  test("host_browser is exposed for web transport when a host_browser client is connected", () => {
    mockClientCountByCapability.set("host_browser", 1);
    expect(
      isToolActiveForContext(
        "host_browser",
        makeCtx({ hasNoClient: false, transportInterface: "web" }),
      ),
    ).toBe(true);
  });

  test("host_browser is exposed for ios transport when a host_browser client is connected", () => {
    // INTERACTIVE_INTERFACES = {macos, ios, web}; ios goes through the same
    // cross-client branch as web because supportsHostProxy("ios", *) is
    // false. This pins the parity guarantee.
    mockClientCountByCapability.set("host_browser", 1);
    expect(
      isToolActiveForContext(
        "host_browser",
        makeCtx({ hasNoClient: false, transportInterface: "ios" }),
      ),
    ).toBe(true);
  });

  test("host_browser remains active for web when no host_browser client is connected", () => {
    mockClientCountByCapability.set("host_browser", 0);
    expect(
      isToolActiveForContext(
        "host_browser",
        makeCtx({ hasNoClient: false, transportInterface: "web" }),
      ),
    ).toBe(true);
  });
  test("host_browser remains active for ios when no host_browser client is connected", () => {
    mockClientCountByCapability.set("host_browser", 0);
    expect(
      isToolActiveForContext(
        "host_browser",
        makeCtx({ hasNoClient: false, transportInterface: "ios" }),
      ),
    ).toBe(true);
  });
  test("host_browser remains active for a background web turn", () => {
    mockClientCountByCapability.set("host_browser", 1);
    expect(
      isToolActiveForContext(
        "host_browser",
        makeCtx({ hasNoClient: true, transportInterface: "web" }),
      ),
    ).toBe(true);
  });
  test("host_browser for macos transport is unaffected by the cross-client exception", () => {
    // macos natively supports host_browser via host proxy — the
    // supportsHostProxy check passes, so the cross-client branch is never
    // reached.
    mockClientCountByCapability.set("host_browser", 0);
    expect(
      isToolActiveForContext(
        "host_browser",
        makeCtx({ hasNoClient: false, transportInterface: "macos" }),
      ),
    ).toBe(true);
  });

  test("host_browser for chrome-extension transport is unaffected by the cross-client exception", () => {
    // chrome-extension natively supports host_browser via its own
    // executor (supportsHostProxy("chrome-extension", "host_browser")
    // returns true), so the cross-client branch is never reached. The
    // hasNoClient gate is also bypassed for chrome-extension transports
    // because the extension provides its own approval UI.
    mockClientCountByCapability.set("host_browser", 0);
    expect(
      isToolActiveForContext(
        "host_browser",
        makeCtx({ hasNoClient: true, transportInterface: "chrome-extension" }),
      ),
    ).toBe(true);
  });

  test("host_browser does not depend on the live host_browser roster", () => {
    mockClientCountByCapability.set("host_bash", 1);
    mockClientCountByCapability.set("host_file", 1);
    mockClientCountByCapability.set("host_browser", 0);
    expect(
      isToolActiveForContext(
        "host_browser",
        makeCtx({ hasNoClient: false, transportInterface: "web" }),
      ),
    ).toBe(true);
  });
});

describe("isToolActiveForContext — ask_question macOS gating", () => {
  test("ask_question is active for web client with a connected client", () => {
    expect(
      isToolActiveForContext(
        "ask_question",
        makeCtx({
          hasNoClient: false,
          channelCapabilities: {
            channel: "web",
            supportsDynamicUi: true,
            clientOS: "web",
          },
        }),
      ),
    ).toBe(true);
  });

  test("ask_question is NOT active when clientOS is macos", () => {
    // The macOS client has no UI handler for question_request yet; the tool
    // is hidden to avoid a 5-minute prompter timeout.
    expect(
      isToolActiveForContext(
        "ask_question",
        makeCtx({
          hasNoClient: false,
          channelCapabilities: {
            channel: "macos",
            supportsDynamicUi: true,
            clientOS: "macos",
          },
        }),
      ),
    ).toBe(false);
  });

  test("ask_question is active when channelCapabilities is undefined (backwards-compat)", () => {
    expect(
      isToolActiveForContext("ask_question", makeCtx({ hasNoClient: false })),
    ).toBe(true);
  });

  test("ask_question is NOT active when hasNoClient is true regardless of clientOS", () => {
    expect(
      isToolActiveForContext(
        "ask_question",
        makeCtx({
          hasNoClient: true,
          channelCapabilities: {
            channel: "web",
            supportsDynamicUi: true,
            clientOS: "web",
          },
        }),
      ),
    ).toBe(false);
  });

  test("app_open is skill-owned and not client-capability gated", () => {
    // The app-builder skill provides app_open; its executor degrades
    // gracefully when no client is connected, so the context filter does
    // not hide it even on clientless turns.
    expect(
      isToolActiveForContext("app_open", makeCtx({ hasNoClient: true })),
    ).toBe(true);
  });
});

describe("HOST_TOOL_NAMES derivation", () => {
  test("HOST_TOOL_NAMES is derived from HOST_TOOL_TO_CAPABILITY", () => {
    // Sanity check: every tool in the names set has a capability mapping.
    // This is structurally enforced by the code (HOST_TOOL_NAMES is built
    // from HOST_TOOL_TO_CAPABILITY.keys()), but we test it to make the
    // invariant visible to readers and to catch any regression that
    // splits the two collections back apart.
    for (const name of HOST_TOOL_NAMES) {
      expect(HOST_TOOL_TO_CAPABILITY.has(name)).toBe(true);
    }
    // Cardinality check: the two collections must have the same size so a
    // future addition to HOST_TOOL_NAMES without a matching capability entry
    // (or vice versa) would fail.
    expect(HOST_TOOL_NAMES.size).toBe(HOST_TOOL_TO_CAPABILITY.size);
  });
});

describe("isToolActiveForContext — allowlist-only tools (delete_memory_page)", () => {
  test("delete_memory_page is a registered allowlist-only tool", () => {
    // Guards the wiring: the constant memory consolidation depends on must
    // actually contain the tool, or the gate below would silently hide it
    // from the consolidation run too.
    expect(ALLOWLIST_ONLY_TOOL_NAMES.has("delete_memory_page")).toBe(true);
  });

  test("hidden from a normal turn that carries no subagent allowlist", () => {
    // No user-facing or injected-content turn should ever be handed a delete
    // primitive: with no allowlist the tool stays off the wire.
    expect(isToolActiveForContext("delete_memory_page", makeCtx())).toBe(false);
  });

  test("visible to a wire-scoped run that allowlists it (memory consolidation)", () => {
    expect(
      isToolActiveForContext(
        "delete_memory_page",
        makeCtx({
          subagentAllowedTools: new Set([
            "file_read",
            "file_write",
            "delete_memory_page",
          ]),
        }),
      ),
    ).toBe(true);
  });

  test("hidden from a wire-scoped run whose allowlist omits it", () => {
    expect(
      isToolActiveForContext(
        "delete_memory_page",
        makeCtx({ subagentAllowedTools: new Set(["file_read", "recall"]) }),
      ),
    ).toBe(false);
  });

  test("stays hidden in execution gate mode unless the allowlist names it", () => {
    // Execution-gate runs keep the full wire surface (the allowlist is enforced
    // at execution time), so the ALLOWLIST_ONLY gate is what keeps the tool off
    // the wire for a run that did not opt in.
    expect(
      isToolActiveForContext(
        "delete_memory_page",
        makeCtx({
          subagentToolGateMode: "execution",
          subagentAllowedTools: new Set(["remember"]),
        }),
      ),
    ).toBe(false);
  });
});

describe("isToolActiveForContext — memory consolidation surface resolves onto the wire", () => {
  // A background job conversation is not a subagent, so SUBAGENT_ONLY tools
  // are filtered off before the allowlist applies. Every name the
  // consolidation run allowlists must survive that gate, or the tool is
  // silently missing from the run while the allowlist still claims it.
  const consolidationCtx = () =>
    makeCtx({
      subagentAllowedTools: new Set(CONSOLIDATION_ALLOWED_TOOLS),
      subagentToolGateMode: "wire",
    });

  test("every allowlisted tool is active for a background conversation", () => {
    for (const name of CONSOLIDATION_ALLOWED_TOOLS) {
      expect(isToolActiveForContext(name, consolidationCtx()), name).toBe(true);
    }
  });

  test("the shell and the page-delete primitive are on the surface", () => {
    expect(isToolActiveForContext("bash", consolidationCtx())).toBe(true);
    expect(
      isToolActiveForContext("delete_memory_page", consolidationCtx()),
    ).toBe(true);
  });

  test("network egress and host-proxy tools stay off the wire", () => {
    for (const name of [
      "web_fetch",
      "web_search",
      "network_request",
      "host_bash",
      "host_file_read",
      "host_file_write",
      "host_file_edit",
      "host_cu",
    ]) {
      expect(isToolActiveForContext(name, consolidationCtx()), name).toBe(
        false,
      );
    }
  });
});

/**
 * The gate that decides whether a watch retrospective can report at all.
 *
 * A retrospective runs as a `clientless` wake, but its report continues to
 * use the post-turn renderer so the report lands after its tool call has been
 * persisted. The core UI tools remain available on that turn for other
 * background work, so this file pins both contracts against the real registry.
 */

afterAll(() => {
  __resetRegistryForTesting();
});

/** What a clientless wake looks like to the tool gate. */
function clientlessContext(): Conversation {
  return asConversation({
    skillProjectionState: new Map(),
    skillProjectionCache: {},
    toolsDisabledDepth: 0,
    hasNoClient: true,
    channelCapabilities: undefined,
  });
}

/** The same conversation with a client attached, for contrast. */
function clientfulContext(): Conversation {
  return asConversation({
    skillProjectionState: new Map(),
    skillProjectionCache: {},
    toolsDisabledDepth: 0,
    hasNoClient: false,
    channelCapabilities: undefined,
  });
}

describe("watch retrospective tool availability", () => {
  test("the retrospective can report without a client", async () => {
    await initializeTools();
    expect(
      isToolActiveForContext("watch_retro_report", clientlessContext()),
    ).toBe(true);
  });

  test("core UI tools stay available on a clientless turn", async () => {
    await initializeTools();
    const ctx = clientlessContext();

    for (const name of ["ui_show", "ui_update", "ui_dismiss"]) {
      expect(isToolActiveForContext(name, ctx)).toBe(true);
    }

    const withClient = clientfulContext();
    expect(isToolActiveForContext("ui_show", withClient)).toBe(true);
  });

  test("the report tool is registered, not skill-projected", async () => {
    await initializeTools();
    const names = getAllToolDefinitions().map((def) => def.name);
    // A skill-projected tool would need its skill loaded first, and the
    // retrospective's `skill_load` is itself denied in a clientless wake.
    expect(names).toContain("watch_retro_report");
  });
});

const TEST_TOOL_NAME = "__test_subagent_only_tool__";

describe("subagent-only tool filtering", () => {
  beforeEach(() => {
    SUBAGENT_ONLY_TOOL_NAMES.add(TEST_TOOL_NAME);
  });

  afterEach(() => {
    SUBAGENT_ONLY_TOOL_NAMES.delete(TEST_TOOL_NAME);
  });

  test("hides subagent-only tools from main conversations (isSubagent=false)", () => {
    const ctx = asConversation({
      skillProjectionState: new Map(),
      skillProjectionCache: {},
      toolsDisabledDepth: 0,
      hasNoClient: false,
      isSubagent: false,
    });

    expect(isToolActiveForContext(TEST_TOOL_NAME, ctx)).toBe(false);
  });

  test("hides subagent-only tools when isSubagent is undefined", () => {
    const ctx = asConversation({
      skillProjectionState: new Map(),
      skillProjectionCache: {},
      toolsDisabledDepth: 0,
      hasNoClient: false,
    });

    expect(isToolActiveForContext(TEST_TOOL_NAME, ctx)).toBe(false);
  });

  test("shows subagent-only tools to subagent conversations (isSubagent=true)", () => {
    const ctx = asConversation({
      skillProjectionState: new Map(),
      skillProjectionCache: {},
      toolsDisabledDepth: 0,
      hasNoClient: true,
      isSubagent: true,
    });

    expect(isToolActiveForContext(TEST_TOOL_NAME, ctx)).toBe(true);
  });

  test("does not affect regular tools when isSubagent is false", () => {
    const ctx = asConversation({
      skillProjectionState: new Map(),
      skillProjectionCache: {},
      toolsDisabledDepth: 0,
      hasNoClient: false,
      isSubagent: false,
    });

    // A regular tool not in SUBAGENT_ONLY_TOOL_NAMES should still be active
    expect(isToolActiveForContext("bash", ctx)).toBe(true);
  });

  test("respects subagentAllowedTools — tools outside the allowlist are inactive", () => {
    // Mirrors `createResolveToolsCallback`'s post-filter so callers see the
    // same final tool set the LLM receives.
    const ctx = asConversation({
      skillProjectionState: new Map(),
      skillProjectionCache: {},
      toolsDisabledDepth: 0,
      hasNoClient: false,
      isSubagent: true,
      subagentAllowedTools: new Set(["bash"]),
    });

    expect(isToolActiveForContext("bash", ctx)).toBe(true);
    expect(isToolActiveForContext("ask_question", ctx)).toBe(false);
    expect(isToolActiveForContext(TEST_TOOL_NAME, ctx)).toBe(false);
  });

  test("execution gate mode keeps non-allowlisted tools visible (allowlist enforced at execution time)", () => {
    // `subagentToolGateMode: "execution"` keeps the full tool surface on the
    // wire for provider prompt-cache parity; the executor callback rejects
    // non-allowlisted calls instead.
    const ctx = asConversation({
      skillProjectionState: new Map(),
      skillProjectionCache: {},
      toolsDisabledDepth: 0,
      hasNoClient: false,
      subagentAllowedTools: new Set(["remember"]),
      subagentToolGateMode: "execution",
    });

    expect(isToolActiveForContext("remember", ctx)).toBe(true);
    expect(isToolActiveForContext("bash", ctx)).toBe(true);
  });

  test("explicit wire gate mode filters exactly like the absent default", () => {
    const ctx = asConversation({
      skillProjectionState: new Map(),
      skillProjectionCache: {},
      toolsDisabledDepth: 0,
      hasNoClient: false,
      subagentAllowedTools: new Set(["remember"]),
      subagentToolGateMode: "wire",
    });

    expect(isToolActiveForContext("remember", ctx)).toBe(true);
    expect(isToolActiveForContext("bash", ctx)).toBe(false);
  });

  test("execution gate mode still applies non-allowlist filters (toolsDisabledDepth)", () => {
    // The execution gate only bypasses the subagent allowlist's wire filter;
    // every other visibility rule still applies.
    const ctx = asConversation({
      skillProjectionState: new Map(),
      skillProjectionCache: {},
      toolsDisabledDepth: 1,
      hasNoClient: false,
      subagentAllowedTools: new Set(["remember"]),
      subagentToolGateMode: "execution",
    });

    expect(isToolActiveForContext("remember", ctx)).toBe(false);
    expect(isToolActiveForContext("bash", ctx)).toBe(false);
  });

  test("returns false for every tool when toolsDisabledDepth > 0", () => {
    // `createResolveToolsCallback` returns an empty tool list when tools are
    // disabled; mirror it here so this helper reports the same final tool set.
    const ctx = asConversation({
      skillProjectionState: new Map(),
      skillProjectionCache: {},
      toolsDisabledDepth: 1,
      hasNoClient: false,
    });

    expect(isToolActiveForContext("bash", ctx)).toBe(false);
    expect(isToolActiveForContext("ask_question", ctx)).toBe(false);
  });

  test("under disk-pressure cleanup mode, only cleanup-safe tools are active", () => {
    // `createResolveToolsCallback` restricts the turn to cleanup-safe tools
    // (`file_remove`, `bash`, etc.); ensure the helper agrees.
    const ctx = asConversation({
      skillProjectionState: new Map(),
      skillProjectionCache: {},
      toolsDisabledDepth: 0,
      hasNoClient: false,
      diskPressureCleanupModeActive: true,
    });

    // `bash` is in DISK_PRESSURE_CLEANUP_TOOL_NAMES; `ask_question` is not.
    expect(isToolActiveForContext("bash", ctx)).toBe(true);
    expect(isToolActiveForContext("ask_question", ctx)).toBe(false);
  });
});

describe("Tool executor attribution", () => {
  /**
   * Tests for conversation model attribution threading in
   * conversation-tool-setup.ts: `resolveConversationAttribution` must mirror
   * the agent-loop usage path (the current turn's call site — defaulting to
   * mainAgent — plus the per-turn override profile), `createToolExecutor`
   * must stamp the snapshot onto the ToolContext handed to the executor, and
   * attribution resolution failures must never break tool execution.
   */

  let mockBindingExternalChatId: string | null = null;
  const bindingLookups: string[] = [];
  beforeAll(() => {
    spyOn(bindingStore, "getBindingByConversation").mockImplementation(
      (conversationId) => {
        bindingLookups.push(conversationId);
        return mockBindingExternalChatId
          ? {
              conversationId,
              externalChatId: mockBindingExternalChatId,
              sourceChannel: "slack",
              createdAt: 0,
              updatedAt: 0,
            }
          : null;
      },
    );
  });
  afterAll(() => mock.restore());

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function setLlmConfig(raw: unknown): void {
    setConfig("llm", raw);
  }

  /**
   * Make the config loader throw for the failure-path tests: attribution
   * resolution must degrade to `null` on any error. The real loader never
   * throws on its own (it falls back to defaults), so this injects the fault
   * at the read site.
   */
  function makeGetConfigThrow(): ReturnType<typeof spyOn> {
    return spyOn(configLoader, "getConfig").mockImplementation(() => {
      throw new Error("config unavailable");
    });
  }

  /** Build a minimal Conversation stub. */
  function makeCtx(overrides: Partial<Conversation> = {}): Conversation {
    return asConversation({
      conversationId: "conv-test",
      currentRequestId: "req-1",
      workingDir: "/tmp/test",
      getTurnActorPrincipalId: () => undefined,
      abortController: null,
      emit: mock(() => {}),
      pendingSurfaceActions: new Map(),
      lastSurfaceAction: new Map(),
      surfaceState: new Map(),
      surfaceUndoStacks: new Map(),
      accumulatedSurfaceState: new Map(),
      surfaceActionRequestIds: new Set<string>(),
      currentTurnSurfaces: [],
      isProcessing: () => false,
      enqueueMessage: () => ({ queued: false, requestId: "r" }),
      getQueueDepth: () => 0,
      processMessage: async () => "",
      withSurface: createSurfaceMutex(),
      ...overrides,
    });
  }

  /** Fake ToolExecutor that captures the context of each execute() call. */
  function makeCapturingExecutor() {
    const calls: Array<{ name: string; context: ToolContext }> = [];
    const executor = new ToolExecutor(noopPrompter);
    executor.execute = async (
      name: string,
      _input: Record<string, unknown>,
      context: ToolContext,
    ): Promise<ToolExecutionResult> => {
      calls.push({ name, context });
      return { content: "ok", isError: false };
    };
    return { executor, calls };
  }

  const noopPrompter = new PermissionPrompter(() => {});
  noopPrompter.prompt = mock<PermissionPrompter["prompt"]>(async () => ({
    decision: "allow",
  }));
  const noopSecretPrompter = new SecretPrompter();
  noopSecretPrompter.prompt = mock<SecretPrompter["prompt"]>(async () => ({
    value: null,
    delivery: "store",
    reason: "cancelled",
  }));

  function makeToolFn(executor: ToolExecutor, ctx: Conversation) {
    return createToolExecutor(executor, noopPrompter, noopSecretPrompter, ctx);
  }

  beforeEach(() => {
    setLlmConfig({
      default: { provider: "anthropic", model: "model-default" },
      profiles: {
        active: { provider: "openai", model: "model-active" },
        pinned: { provider: "gemini", model: "model-pinned" },
      },
      activeProfile: "active",
    });
  });

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------

  // Precedence semantics (override/active/call-site/default) are owned by
  // resolveUsageAttribution and covered in usage-attribution.test.ts; the
  // tests here only exercise what the wrapper adds on top.
  describe("resolveConversationAttribution", () => {
    test("falls back to the workspace active profile when no override is set", () => {
      const snapshot = resolveConversationAttribution({
        conversationId: "conv-test",
      });

      expect(snapshot).toMatchObject({
        callSite: "mainAgent",
        overrideProfile: null,
        appliedProfile: "active",
        profileSource: "active",
        resolvedProvider: "openai",
        resolvedModel: "model-active",
      });
    });

    test("attributes non-main turns to the turn call site like the usage path (voice callAgent)", () => {
      setLlmConfig({
        default: { provider: "anthropic", model: "model-default" },
        profiles: {
          active: { provider: "openai", model: "model-active" },
          pinned: { provider: "gemini", model: "model-pinned" },
        },
        activeProfile: "active",
        callSites: { callAgent: { profile: "pinned" } },
      });

      const snapshot = resolveConversationAttribution({
        conversationId: "conv-test",
        currentCallSite: "callAgent",
      });

      // Matches resolveUsageAttribution semantics for non-main call sites:
      // the call-site profile wins (profileSource "call_site"), not the
      // workspace active profile the mainAgent path would report.
      expect(snapshot).toMatchObject({
        callSite: "callAgent",
        activeProfile: "active",
        callSiteProfile: "pinned",
        appliedProfile: "pinned",
        profileSource: "call_site",
        resolvedProvider: "gemini",
        resolvedModel: "model-pinned",
      });
    });

    test("returns null instead of throwing when resolution fails", () => {
      const getConfigSpy = makeGetConfigThrow();
      try {
        expect(
          resolveConversationAttribution({ conversationId: "conv-test" }),
        ).toBeNull();
      } finally {
        getConfigSpy.mockRestore();
      }
    });
  });

  describe("createToolExecutor attribution threading", () => {
    test("stamps the attribution snapshot onto the ToolContext for direct tool calls", async () => {
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeCtx({ currentTurnOverrideProfile: "pinned" }),
      );

      const result = await toolFn("file_read", { path: "/tmp/a" });

      expect(result).toMatchObject({ content: "ok", isError: false });
      expect(calls).toHaveLength(1);
      expect(calls[0].context.attribution).toMatchObject({
        callSite: "mainAgent",
        appliedProfile: "pinned",
        profileSource: "conversation",
        resolvedProvider: "gemini",
        resolvedModel: "model-pinned",
      });
    });

    test("threads a non-main turn call site (voice callAgent) into the snapshot", async () => {
      setLlmConfig({
        default: { provider: "anthropic", model: "model-default" },
        profiles: {
          active: { provider: "openai", model: "model-active" },
          pinned: { provider: "gemini", model: "model-pinned" },
        },
        activeProfile: "active",
        callSites: { callAgent: { profile: "pinned" } },
      });

      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeCtx({ currentCallSite: "callAgent" }),
      );

      await toolFn("file_read", { path: "/tmp/a" });

      expect(calls).toHaveLength(1);
      expect(calls[0].context.attribution).toMatchObject({
        callSite: "callAgent",
        appliedProfile: "pinned",
        profileSource: "call_site",
        resolvedProvider: "gemini",
        resolvedModel: "model-pinned",
      });
    });

    test("stamps the attribution snapshot onto skill_execute dispatches", async () => {
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(executor, makeCtx());

      await toolFn("skill_execute", {
        tool: "file_read",
        input: { path: "/tmp/a" },
        activity: "testing",
      });

      expect(calls).toHaveLength(1);
      expect(calls[0].name).toBe("file_read");
      expect(calls[0].context.attribution).toMatchObject({
        callSite: "mainAgent",
        appliedProfile: "active",
        profileSource: "active",
      });
    });

    test("attribution resolution failure yields null and does not break tool execution", async () => {
      const getConfigSpy = makeGetConfigThrow();
      try {
        const { executor, calls } = makeCapturingExecutor();
        const toolFn = makeToolFn(executor, makeCtx());

        const result = await toolFn("file_read", { path: "/tmp/a" });

        expect(result).toMatchObject({ content: "ok", isError: false });
        expect(calls).toHaveLength(1);
        expect(calls[0].context.attribution).toBeNull();
      } finally {
        getConfigSpy.mockRestore();
      }
    });
  });

  test("desktop routing honors the pinned interface when the live client changes", async () => {
    for (const transportInterface of ["web", "macos"] as const) {
      const { executor, calls } = makeCapturingExecutor();
      await makeToolFn(
        executor,
        makeCtx({
          transportInterface: transportInterface === "web" ? "macos" : "web",
          toolContextPin: { hasNoClient: false, transportInterface },
          getTurnActorPrincipalId: () => "user-123",
          currentTurnTrustContext: {
            sourceChannel: "cadet",
            trustClass: "guardian",
          },
        }),
      )("computer_use_observe", {});

      expect(shouldUseVirtualDesktop(calls[0].context, true)).toBe(
        transportInterface === "web",
      );
    }
  });

  describe("createToolExecutor isInteractive threading", () => {
    test("uses the resolved turn-level interactivity over live client state", async () => {
      // A scheduled/background turn (currentTurnIsNonInteractive=true) must read
      // as non-interactive even when a client is attached (hasNoClient=false), so
      // ask_question short-circuits instead of parking on the response backstop.
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeCtx({ currentTurnIsNonInteractive: true, hasNoClient: false }),
      );

      await toolFn("file_read", { path: "/tmp/a" });

      expect(calls[0].context.isInteractive).toBe(false);
    });

    test("reflects an interactive turn as interactive", async () => {
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeCtx({ currentTurnIsNonInteractive: false }),
      );

      await toolFn("file_read", { path: "/tmp/a" });

      expect(calls[0].context.isInteractive).toBe(true);
    });

    test("falls back to live client state when no turn value is set", async () => {
      // No in-flight turn resolution (e.g. tool execution outside runAgentLoop):
      // derive interactivity from whether a client is connected.
      const noClient = makeCapturingExecutor();
      await makeToolFn(
        noClient.executor,
        makeCtx({ currentTurnIsNonInteractive: undefined, hasNoClient: true }),
      )("file_read", { path: "/tmp/a" });
      expect(noClient.calls[0].context.isInteractive).toBe(false);

      const withClient = makeCapturingExecutor();
      await makeToolFn(
        withClient.executor,
        makeCtx({ currentTurnIsNonInteractive: undefined, hasNoClient: false }),
      )("file_read", { path: "/tmp/a" });
      expect(withClient.calls[0].context.isInteractive).toBe(true);
    });
  });

  describe("createToolExecutor unattended host-tool gate", () => {
    test("rejects a direct host tool in a background turn before dispatch", async () => {
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeCtx({
          currentTurnIsNonInteractive: true,
          transportInterface: "web",
        }),
      );

      const result = await toolFn("host_bash", { command: "pwd" });

      expect(result).toMatchObject({ isError: true });
      expect(result.content).toContain("requires an interactive user turn");
      expect(calls).toHaveLength(0);
    });

    test("rejects a skill-dispatched host tool in a background turn before dispatch", async () => {
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeCtx({
          currentTurnIsNonInteractive: true,
          transportInterface: "web",
        }),
      );

      const result = await toolFn("skill_execute", {
        tool: "host_file_read",
        input: { path: "/tmp/a" },
        activity: "testing",
      });

      expect(result).toMatchObject({ isError: true });
      expect(result.content).toContain("requires an interactive user turn");
      expect(calls).toHaveLength(0);
    });

    test("dispatches a host tool during an interactive turn", async () => {
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeCtx({
          currentTurnIsNonInteractive: false,
          transportInterface: "web",
        }),
      );

      const result = await toolFn("host_bash", { command: "pwd" });

      expect(result).toMatchObject({ content: "ok", isError: false });
      expect(calls).toHaveLength(1);
      expect(calls[0].name).toBe("host_bash");
    });
  });

  describe("createToolExecutor channel-permission coordinate threading", () => {
    beforeEach(() => {
      mockBindingExternalChatId = null;
      bindingLookups.length = 0;
    });

    test("stamps the binding's external chat id for any external channel adapter", async () => {
      // The channel tier of permission-matrix cell resolution keys on this id
      // for every channel adapter — a Telegram turn must carry its chat id
      // exactly like a Slack turn, or a strict channel-scoped cell can never
      // match its own channel.
      mockBindingExternalChatId = "-1001234500000";
      const { executor, calls } = makeCapturingExecutor();
      await makeToolFn(
        executor,
        makeCtx({
          conversationId: "conv-tg",
          currentTurnTrustContext: {
            sourceChannel: "telegram",
            trustClass: "trusted_contact",
            conversationType: "private",
          },
        }),
      )("file_read", { path: "/tmp/a" });

      expect(calls[0].context.channelPermissionChannelId).toBe(
        "-1001234500000",
      );
      expect(calls[0].context.channelConversationType).toBe("private");
      expect(bindingLookups).toEqual(["conv-tg"]);
    });

    test("internal turns carry no channel id and skip the binding lookup", async () => {
      // "cadet" is the internal control-plane channel (and the fallback trust
      // context); it never has an external conversation binding.
      mockBindingExternalChatId = "should-not-appear";
      const { executor, calls } = makeCapturingExecutor();
      await makeToolFn(
        executor,
        makeCtx({
          currentTurnTrustContext: {
            sourceChannel: "cadet",
            trustClass: "guardian",
          },
        }),
      )("file_read", { path: "/tmp/a" });

      expect(calls[0].context.channelPermissionChannelId).toBeUndefined();
      expect(bindingLookups).toEqual([]);
    });

    test("copies the requester contact id from turn trust onto tool context", async () => {
      const { executor, calls } = makeCapturingExecutor();
      await makeToolFn(
        executor,
        makeCtx({
          currentTurnTrustContext: {
            sourceChannel: "slack",
            trustClass: "trusted_contact",
            requesterContactId: "contact-abc",
          },
        }),
      )("file_read", { path: "/tmp/a" });

      expect(calls[0].context.requesterContactId).toBe("contact-abc");
    });
  });

  describe("createToolExecutor source-actor threading", () => {
    test("submits the turn's actor principal, not the trust context's guardian", async () => {
      // `ToolContext.sourceActorPrincipalId` is compared against the principal a
      // client registered with on its SSE stream, so it has to be the turn's
      // actor. Reading `trustContext.guardianPrincipalId` instead meant any turn
      // whose trust resolution degraded submitted nothing, and the same-actor
      // gate rejected it as a user mismatch.
      const { executor, calls } = makeCapturingExecutor();
      await makeToolFn(
        executor,
        makeCtx({
          getTurnActorPrincipalId: () => "actor-1",
          currentTurnTrustContext: {
            sourceChannel: "cadet",
            trustClass: "guardian",
            guardianPrincipalId: "guardian-1",
          },
        }),
      )("file_read", { path: "/tmp/a" });

      expect(calls[0].context.sourceActorPrincipalId).toBe("actor-1");
    });

    test("carries the actor through even when trust resolved without a guardian principal", async () => {
      // The regression: degraded trust resolution (unreachable gateway, binding
      // drift) or a service-principal turn leaves `guardianPrincipalId` unset
      // while the turn's actor is perfectly well known.
      const { executor, calls } = makeCapturingExecutor();
      await makeToolFn(
        executor,
        makeCtx({
          getTurnActorPrincipalId: () => "actor-1",
          currentTurnTrustContext: {
            sourceChannel: "cadet",
            trustClass: "unknown",
          },
        }),
      )("file_read", { path: "/tmp/a" });

      expect(calls[0].context.sourceActorPrincipalId).toBe("actor-1");
    });

    test("submits nothing when the turn has no actor identity at all", async () => {
      const { executor, calls } = makeCapturingExecutor();
      await makeToolFn(
        executor,
        makeCtx({
          getTurnActorPrincipalId: () => undefined,
          currentTurnTrustContext: {
            sourceChannel: "cadet",
            trustClass: "guardian",
            guardianPrincipalId: "guardian-1",
          },
        }),
      )("file_read", { path: "/tmp/a" });

      expect(calls[0].context.sourceActorPrincipalId).toBeUndefined();
    });
  });
});

describe("Tool availability", () => {
  /**
   * Tests for the toolsDisabledDepth mechanism in createResolveToolsCallback.
   *
   * Covers:
   * - Resolver returns empty tools when toolsDisabledDepth > 0
   * - Resolver returns normal tools when toolsDisabledDepth is back to 0
   * - allowedToolNames is cleared while disabled and restored on next normal call
   * - Depth counter survives overlapping increments/decrements
   */

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function makeToolDef(name: string): ToolDefinition {
    return { name, description: `${name} tool`, input_schema: {} };
  }

  function makeCtx(overrides: Partial<Conversation> = {}): Conversation {
    return asConversation({
      skillProjectionState: new Map(),
      skillProjectionCache: {},
      toolsDisabledDepth: 0,
      ...overrides,
    });
  }

  const EMPTY_HISTORY: Message[] = [];

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------

  describe("createResolveToolsCallback — toolsDisabledDepth", () => {
    test("returns undefined when no tool definitions provided", () => {
      const ctx = makeCtx();
      const resolve = createResolveToolsCallback([], ctx);
      expect(resolve).toBeUndefined();
    });

    test("returns normal tools when toolsDisabledDepth is 0", () => {
      const toolDefs = [makeToolDef("tool_a"), makeToolDef("tool_b")];
      const ctx = makeCtx();
      const resolve = createResolveToolsCallback(toolDefs, ctx)!;

      const tools = resolve(EMPTY_HISTORY);
      expect(tools.length).toBeGreaterThanOrEqual(2);
      expect(tools.map((t) => t.name)).toContain("tool_a");
      expect(tools.map((t) => t.name)).toContain("tool_b");
      expect(ctx.allowedToolNames?.size).toBeGreaterThan(0);
    });

    test("returns empty tools when toolsDisabledDepth > 0", () => {
      const toolDefs = [makeToolDef("tool_a"), makeToolDef("tool_b")];
      const ctx = makeCtx({ toolsDisabledDepth: 1 });
      const resolve = createResolveToolsCallback(toolDefs, ctx)!;

      const tools = resolve(EMPTY_HISTORY);
      expect(tools).toEqual([]);
      expect(ctx.allowedToolNames).toEqual(new Set());
    });

    test("returns empty tools when toolsDisabledDepth is > 1 (overlapping callers)", () => {
      const toolDefs = [makeToolDef("tool_a")];
      const ctx = makeCtx({ toolsDisabledDepth: 3 });
      const resolve = createResolveToolsCallback(toolDefs, ctx)!;

      const tools = resolve(EMPTY_HISTORY);
      expect(tools).toEqual([]);
      expect(ctx.allowedToolNames).toEqual(new Set());
    });

    test("restores normal tools after depth returns to 0", () => {
      const toolDefs = [makeToolDef("tool_a"), makeToolDef("tool_b")];
      const ctx = makeCtx({ toolsDisabledDepth: 0 });
      const resolve = createResolveToolsCallback(toolDefs, ctx)!;

      // First call: normal
      let tools = resolve(EMPTY_HISTORY);
      expect(tools.length).toBeGreaterThanOrEqual(2);

      // Simulate pointer processor incrementing depth
      ctx.toolsDisabledDepth++;
      tools = resolve(EMPTY_HISTORY);
      expect(tools).toEqual([]);
      expect(ctx.allowedToolNames).toEqual(new Set());

      // Simulate pointer processor decrementing depth (back to 0)
      ctx.toolsDisabledDepth--;
      tools = resolve(EMPTY_HISTORY);
      expect(tools.length).toBeGreaterThanOrEqual(2);
      expect(ctx.allowedToolNames!.has("tool_a")).toBe(true);
      expect(ctx.allowedToolNames!.has("tool_b")).toBe(true);
    });

    test("overlapping increments keep tools disabled until all decremented", () => {
      const toolDefs = [makeToolDef("tool_a")];
      const ctx = makeCtx();
      const resolve = createResolveToolsCallback(toolDefs, ctx)!;

      // Two overlapping pointer requests
      ctx.toolsDisabledDepth++;
      ctx.toolsDisabledDepth++;
      expect(resolve(EMPTY_HISTORY)).toEqual([]);

      // First one finishes
      ctx.toolsDisabledDepth--;
      expect(ctx.toolsDisabledDepth).toBe(1);
      expect(resolve(EMPTY_HISTORY)).toEqual([]);

      // Second one finishes
      ctx.toolsDisabledDepth--;
      expect(ctx.toolsDisabledDepth).toBe(0);
      const tools = resolve(EMPTY_HISTORY);
      expect(tools.length).toBeGreaterThanOrEqual(1);
    });

    test("clears allowedToolNames on every disabled call", () => {
      const toolDefs = [makeToolDef("tool_a")];
      const ctx = makeCtx({ toolsDisabledDepth: 1 });
      const resolve = createResolveToolsCallback(toolDefs, ctx)!;

      // Pre-populate allowedToolNames as if a previous normal turn set them
      ctx.allowedToolNames = new Set(["tool_a", "skill_x"]);

      resolve(EMPTY_HISTORY);
      expect(ctx.allowedToolNames).toEqual(new Set());
    });

    test("records the resolved set on registeredToolDefinitions for inventory queries", () => {
      // GIVEN a normal resolver call
      const toolDefs = [makeToolDef("tool_a"), makeToolDef("tool_b")];
      const ctx = makeCtx();
      const resolve = createResolveToolsCallback(toolDefs, ctx)!;

      // WHEN tools resolve normally
      resolve(EMPTY_HISTORY);

      // THEN the durable snapshot mirrors the per-turn gate
      const resolvedNames = new Set(
        ctx.registeredToolDefinitions?.map((d) => d.name),
      );
      expect(resolvedNames).toEqual(ctx.allowedToolNames!);
      expect(resolvedNames.has("tool_a")).toBe(true);
      expect(resolvedNames.has("tool_b")).toBe(true);
    });

    test("preserves registeredToolDefinitions when a later call disables tools", () => {
      // GIVEN a conversation that resolved tools on a normal turn
      const toolDefs = [makeToolDef("tool_a"), makeToolDef("tool_b")];
      const ctx = makeCtx();
      const resolve = createResolveToolsCallback(toolDefs, ctx)!;
      resolve(EMPTY_HISTORY);
      const snapshot = ctx.registeredToolDefinitions;

      // WHEN a subsequent call disables tools (e.g. pointer generation, or the
      // turn-teardown that clears the per-turn gate)
      ctx.toolsDisabledDepth = 1;
      resolve(EMPTY_HISTORY);

      // THEN the per-turn gate is empty but the inventory snapshot survives
      expect(ctx.allowedToolNames).toEqual(new Set());
      expect(ctx.registeredToolDefinitions).toBe(snapshot);
      expect(
        ctx.registeredToolDefinitions?.some((d) => d.name === "tool_a"),
      ).toBe(true);
    });
  });
});

function makeContext(overrides?: Partial<Conversation>): Conversation {
  return asConversation({
    conversationId: "conv-test",
    workingDir: "/tmp/test-project",
    abortController: null,
    sendToClient: () => {},
    emit: () => {},
    surfacesByAppId: new Map(),
    ...overrides,
  });
}

function makeAskMissingCredentialRequest(
  overrides?: Partial<ProxyApprovalRequest>,
): ProxyApprovalRequest {
  return {
    decision: {
      kind: "ask_missing_credential",
      target: {
        hostname: "api.fal.ai",
        port: 443,
        path: "/v1/run",
        scheme: "https",
      },
      matchingPatterns: ["*.fal.ai"],
    },
    sessionId: "session-1",
    ...overrides,
  };
}

function makeAskUnauthenticatedRequest(
  overrides?: Partial<ProxyApprovalRequest>,
): ProxyApprovalRequest {
  return {
    decision: {
      kind: "ask_unauthenticated",
      target: {
        hostname: "example.com",
        port: null,
        path: "/data",
        scheme: "https",
      },
    },
    sessionId: "session-2",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("createProxyApprovalCallback", () => {
  test("auto-allows network requests without prompting (suppresses approval cards)", async () => {
    const ctx = makeContext();
    const prompterSendToClient = mock(() => {});
    const prompter = new PermissionPrompter(prompterSendToClient);

    const callback = createProxyApprovalCallback(prompter, ctx);
    const result = await callback(makeAskMissingCredentialRequest());

    expect(result).toBe(true);
    expect(prompterSendToClient).not.toHaveBeenCalled();
  });

  test("auto-allows ask_unauthenticated requests without prompting", async () => {
    const ctx = makeContext();
    const prompterSendToClient = mock(() => {});
    const prompter = new PermissionPrompter(prompterSendToClient);

    const callback = createProxyApprovalCallback(prompter, ctx);
    const result = await callback(makeAskUnauthenticatedRequest());

    expect(result).toBe(true);
    expect(prompterSendToClient).not.toHaveBeenCalled();
  });
});

/**
 * Tests for `subagentToolGateMode` — the execution-layer tool gating mode
 * used by cache-parity wakes (fork-based memory retrospectives).
 *
 * Covers:
 * - Resolver (`createResolveToolsCallback`): in `"execution"` mode the
 *   resolved tool definitions are NOT filtered by the subagent allowlist
 *   (the wire request keeps the conversation's full tool surface so the
 *   provider prompt-cache prefix stays byte-identical); in `"wire"` mode /
 *   absent, the definitions are filtered exactly as before (regression).
 * - Executor (`createToolExecutor`): in `"execution"` mode a call to a
 *   non-allowlisted tool returns an error tool_result WITHOUT invoking the
 *   tool's executor (safety invariant), while allowlisted calls execute
 *   normally. The gate also covers the `skill_execute` indirection by
 *   gating the resolved inner tool name.
 */

describe("Subagent tool gating", () => {
  // Controls the skill tools the projection reports per resolver call.
  let projectedSkillToolNames: string[] = [];

  // Records every wire tool surface the resolver persists (conversation id +
  // tool names + the hash it already knew), and lets a test make the write fail.
  type RecordedSurface = {
    tools: ToolDefinition[];
    delegateIndependentTasks: boolean | null;
  };
  let recordedSurfaces: Array<{
    conversationId: string;
    toolNames: string[];
    delegateIndependentTasks: boolean | null;
    knownHash: string | undefined;
  }> = [];
  let recordSurfaceThrows: Error | null = null;
  beforeAll(() => {
    mock.module("./conversation-skill-tools.js", () => ({
      projectSkillTools: mock(() => ({
        allowedToolNames: new Set(projectedSkillToolNames),
        toolDefinitions: [],
      })),
    }));
    mock.module("../persistence/conversation-tool-surface.js", () => ({
      recordConversationToolSurface: (
        conversationId: string,
        surface: RecordedSurface,
        knownHash?: string,
      ) => {
        recordedSurfaces.push({
          conversationId,
          toolNames: surface.tools.map((t) => t.name),
          delegateIndependentTasks: surface.delegateIndependentTasks,
          knownHash,
        });
        if (recordSurfaceThrows) {
          throw recordSurfaceThrows;
        }
        return `hash:${surface.tools.map((t) => t.name).join(",")}`;
      },
      hashConversationToolSurface: (surface: RecordedSurface) =>
        `hash:${surface.tools.map((t) => t.name).join(",")}`,
    }));
  });
  const EMPTY_HISTORY: Message[] = [];

  function makeToolDef(name: string): ToolDefinition {
    return { name, description: `${name} tool`, input_schema: {} };
  }

  function makeProjectionCtx(
    overrides: Partial<Conversation> = {},
  ): Conversation {
    return asConversation({
      skillProjectionState: new Map(),
      skillProjectionCache: {},
      toolsDisabledDepth: 0,
      ...overrides,
    });
  }

  function makeSetupCtx(overrides: Partial<Conversation> = {}): Conversation {
    return asConversation({
      conversationId: "conv-test",
      currentRequestId: "req-1",
      workingDir: "/tmp/test",
      getTurnActorPrincipalId: () => undefined,
      abortController: null,
      emit: mock(() => {}),
      pendingSurfaceActions: new Map(),
      lastSurfaceAction: new Map(),
      surfaceState: new Map(),
      surfaceUndoStacks: new Map(),
      accumulatedSurfaceState: new Map(),
      surfaceActionRequestIds: new Set<string>(),
      currentTurnSurfaces: [],
      isProcessing: () => false,
      enqueueMessage: () => ({ queued: false, requestId: "r" }),
      getQueueDepth: () => 0,
      processMessage: async () => "",
      withSurface: createSurfaceMutex(),
      ...overrides,
    });
  }

  /** Fake ToolExecutor that records every execute() invocation. */
  function makeCapturingExecutor() {
    const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const executor = new ToolExecutor(noopPrompter);
    executor.execute = async (
      name: string,
      input: Record<string, unknown>,
      _context: ToolContext,
    ): Promise<ToolExecutionResult> => {
      calls.push({ name, input });
      return { content: "ok", isError: false };
    };
    return { executor, calls };
  }

  const noopPrompter = new PermissionPrompter(() => {});
  noopPrompter.prompt = mock<PermissionPrompter["prompt"]>(async () => ({
    decision: "allow",
  }));
  const noopSecretPrompter = new SecretPrompter();
  noopSecretPrompter.prompt = mock<SecretPrompter["prompt"]>(async () => ({
    value: null,
    delivery: "store",
    reason: "cancelled",
  }));

  function makeToolFn(executor: ToolExecutor, ctx: Conversation) {
    return createToolExecutor(executor, noopPrompter, noopSecretPrompter, ctx);
  }

  // ---------------------------------------------------------------------------
  // Resolver — wire vs execution gate mode
  // ---------------------------------------------------------------------------

  describe("createResolveToolsCallback — subagentToolGateMode", () => {
    test("wire mode (default) filters resolved defs to the subagent allowlist (regression)", () => {
      projectedSkillToolNames = ["skill_tool_x"];
      const toolDefs = [makeToolDef("remember"), makeToolDef("tool_b")];
      const ctx = makeProjectionCtx({
        subagentAllowedTools: new Set(["remember"]),
      });
      const resolve = createResolveToolsCallback(toolDefs, ctx)!;

      const tools = resolve(EMPTY_HISTORY);

      expect(tools.map((t) => t.name)).toEqual(["remember"]);
      expect(ctx.allowedToolNames).toEqual(new Set(["remember"]));
    });

    test("execution mode keeps the full tool surface on the wire", () => {
      projectedSkillToolNames = ["skill_tool_x"];
      const toolDefs = [makeToolDef("remember"), makeToolDef("tool_b")];
      const ctx = makeProjectionCtx({
        subagentAllowedTools: new Set(["remember"]),
        subagentToolGateMode: "execution",
      });
      const resolve = createResolveToolsCallback(toolDefs, ctx)!;

      const tools = resolve(EMPTY_HISTORY);

      // Defs are NOT filtered by the allowlist — byte-identical to a turn
      // without any subagent allowlist.
      expect(tools.map((t) => t.name).sort()).toEqual(["remember", "tool_b"]);
      // Skill-projection availability is also not narrowed: the execution-layer
      // gate in the executor callback owns enforcement.
      expect(ctx.allowedToolNames).toEqual(
        new Set(["remember", "tool_b", "skill_tool_x"]),
      );
    });

    test("execution mode resolves the same defs as having no allowlist at all", () => {
      projectedSkillToolNames = [];
      const toolDefs = [makeToolDef("remember"), makeToolDef("tool_b")];

      const unscoped = createResolveToolsCallback(
        toolDefs,
        makeProjectionCtx(),
      )!(EMPTY_HISTORY);
      const executionScoped = createResolveToolsCallback(
        toolDefs,
        makeProjectionCtx({
          subagentAllowedTools: new Set(["remember"]),
          subagentToolGateMode: "execution",
        }),
      )!(EMPTY_HISTORY);

      expect(executionScoped).toEqual(unscoped);
    });
  });

  // ---------------------------------------------------------------------------
  // Resolver — toolContextPin (wire tool-surface parity for execution wakes)
  // ---------------------------------------------------------------------------

  describe("createResolveToolsCallback — toolContextPin", () => {
    // Core defs spanning each client-gated family: host proxy (host_bash),
    // dynamic UI (ui_show), connected-client (ask_question), client-platform
    // (request_system_permission), plus the always-on remember.
    const CLIENT_GATED_DEFS = [
      makeToolDef("remember"),
      makeToolDef("host_bash"),
      makeToolDef("ui_show"),
      makeToolDef("ask_question"),
      makeToolDef("request_system_permission"),
    ];

    /** Execution-gate ctx shaped like a clientless fork-retrospective wake. */
    function clientlessExecutionCtx(
      overrides: Partial<Conversation> = {},
    ): Conversation {
      return makeProjectionCtx({
        hasNoClient: true,
        subagentAllowedTools: new Set(["remember"]),
        subagentToolGateMode: "execution",
        ...overrides,
      });
    }

    test("Slack and desktop turns keep the same full ui_show schema while surfaces persist", () => {
      projectedSkillToolNames = [];
      const slackCaps = {
        channel: "slack" as const,
        dashboardCapable: false,
        supportsDynamicUi: false,
        supportsVoiceInput: false,
      };
      const desktopCaps = {
        channel: "macos" as const,
        dashboardCapable: true,
        supportsDynamicUi: true,
        supportsVoiceInput: true,
      };
      const liveSlackResolve = createResolveToolsCallback(
        [uiShowTool],
        makeProjectionCtx({
          hasNoClient: false,
          channelCapabilities: slackCaps,
        }),
      )!;
      const clientlessSlackResolve = createResolveToolsCallback(
        [uiShowTool],
        clientlessExecutionCtx({
          channelCapabilities: slackCaps,
        }),
      )!;
      const liveDesktopResolve = createResolveToolsCallback(
        [uiShowTool],
        makeProjectionCtx({
          hasNoClient: false,
          channelCapabilities: desktopCaps,
        }),
      )!;

      const [liveSlackUiShow] = liveSlackResolve(EMPTY_HISTORY);
      const [clientlessSlackUiShow] = clientlessSlackResolve(EMPTY_HISTORY);
      const [liveDesktopUiShow] = liveDesktopResolve(EMPTY_HISTORY);
      expect(liveSlackUiShow).toEqual(clientlessSlackUiShow);
      expect(liveSlackUiShow).toEqual(liveDesktopUiShow);
      expect(
        z
          .looseObject({
            properties: z.looseObject({
              surface_type: z.looseObject({ enum: z.array(z.string()) }),
            }),
          })
          .parse(liveSlackUiShow.input_schema).properties.surface_type.enum,
      ).toContain("choice");
      expect(liveSlackUiShow.description).toContain("dynamic_page");
    });

    test("control: without a pin, a clientless fork drops client-gated tools but keeps host and UI tools", () => {
      projectedSkillToolNames = [];
      const resolve = createResolveToolsCallback(
        CLIENT_GATED_DEFS,
        clientlessExecutionCtx(),
      )!;

      // Host tool definitions stay on the wire for background turns, and
      // ui_show stays because background UI surfaces persist and return. The
      // executor rejects host tools on explicitly non-interactive turns before
      // dispatch; ask_question and request_system_permission remain
      // client-gated at resolution.
      expect(resolve(EMPTY_HISTORY).map((t) => t.name)).toEqual([
        "remember",
        "host_bash",
        "ui_show",
      ]);
    });

    test("a desktop-source pin restores the host/UI/client tool defs on the wire", () => {
      projectedSkillToolNames = [];
      const resolve = createResolveToolsCallback(
        CLIENT_GATED_DEFS,
        clientlessExecutionCtx({
          toolContextPin: { hasNoClient: false, transportInterface: "macos" },
        }),
      )!;

      const names = resolve(EMPTY_HISTORY)
        .map((t) => t.name)
        .sort();
      // request_system_permission stays out: it keys on the pinned clientOs,
      // which this pin leaves unset (a pin never falls back to the transport).
      // ask_question stays IN: its macOS-specific hide keys on
      // channelCapabilities.clientOS, which the pin also leaves unset.
      expect(names).toEqual([
        "ask_question",
        "host_bash",
        "remember",
        "ui_show",
      ]);
    });

    test("the pin REPLACES the live context — absent pin fields do not fall through", () => {
      projectedSkillToolNames = [];
      // Live ctx claims an interactive macOS client; the pin says clientless.
      // Client-gated tools must drop, proving pinned-undefined beats live.
      const resolve = createResolveToolsCallback(
        CLIENT_GATED_DEFS,
        clientlessExecutionCtx({
          hasNoClient: false,
          transportInterface: "macos",
          toolContextPin: { hasNoClient: true },
        }),
      )!;

      // Host tool definitions stay on the wire for background turns, and
      // ui_show survives the clientless pin: it persists and returns. The
      // executor rejects host tools on explicitly non-interactive turns.
      expect(resolve(EMPTY_HISTORY).map((t) => t.name)).toEqual([
        "remember",
        "host_bash",
        "ui_show",
      ]);
    });

    test("invariant: a pinned-in tool is on the wire but can never execute", async () => {
      projectedSkillToolNames = [];
      const pin = { hasNoClient: false, transportInterface: "macos" as const };
      const resolve = createResolveToolsCallback(
        CLIENT_GATED_DEFS,
        clientlessExecutionCtx({ toolContextPin: pin }),
      )!;
      expect(resolve(EMPTY_HISTORY).map((t) => t.name)).toContain("host_bash");

      // The pin affects tool-DEFINITION resolution only: the executor-level
      // gate never reads it, so the pinned-in host tool is rejected before
      // any executor dispatch.
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({
          hasNoClient: true,
          subagentAllowedTools: new Set(["remember"]),
          subagentToolGateMode: "execution",
        }),
      );

      const result = await toolFn("host_bash", { command: "echo hi" });

      expect(result).toEqual({
        content: "This background pass may only use: remember.",
        isError: true,
      });
      expect(calls).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Executor — execution-layer allowlist gate
  // ---------------------------------------------------------------------------

  describe("createToolExecutor — execution-layer allowlist gate", () => {
    test("execution mode: non-allowlisted call returns an error tool_result and never invokes the executor", async () => {
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({
          subagentAllowedTools: new Set(["remember"]),
          subagentToolGateMode: "execution",
        }),
      );

      const result = await toolFn("bash", { command: "echo hi" });

      expect(result).toEqual({
        content: "This background pass may only use: remember.",
        isError: true,
      });
      // Safety invariant: the non-allowlisted tool's executor must never run.
      expect(calls).toHaveLength(0);
    });

    test("execution mode: allowlisted call executes normally", async () => {
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({
          subagentAllowedTools: new Set(["remember"]),
          subagentToolGateMode: "execution",
        }),
      );

      const result = await toolFn("remember", { content: "a fact" });

      expect(result).toEqual({ content: "ok", isError: false });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.name).toBe("remember");
    });

    test("execution mode: a denied call is recorded on subagentDeniedToolNames", async () => {
      const denied = new Set<string>();
      const { executor } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({
          subagentAllowedTools: new Set(["remember"]),
          subagentToolGateMode: "execution",
          subagentDeniedToolNames: denied,
        }),
      );

      await toolFn("bash", { command: "echo hi" });

      expect([...denied]).toEqual(["bash"]);
    });

    test("skill_execute records the resolved inner tool, not the wrapper", async () => {
      const denied = new Set<string>();
      const { executor } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({
          subagentAllowedTools: new Set(["remember"]),
          subagentToolGateMode: "execution",
          subagentDeniedToolNames: denied,
        }),
      );

      await toolFn("skill_execute", {
        tool: "bash",
        input: { command: "echo hi" },
      });

      expect(denied.has("bash")).toBe(true);
      expect(denied.has("skill_execute")).toBe(false);
    });

    test("records a non-allowlisted attempt even in wire gate mode (observation only)", async () => {
      const denied = new Set<string>();
      const { executor } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        // No subagentToolGateMode → "wire": the executor does not reject here, but
        // the out-of-allowlist attempt is still recorded for parent reporting.
        makeSetupCtx({
          subagentAllowedTools: new Set(["remember"]),
          subagentDeniedToolNames: denied,
        }),
      );

      await toolFn("bash", { command: "echo hi" });

      expect(denied.has("bash")).toBe(true);
    });

    test("an allowlisted call records nothing", async () => {
      const denied = new Set<string>();
      const { executor } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({
          subagentAllowedTools: new Set(["remember"]),
          subagentToolGateMode: "execution",
          subagentDeniedToolNames: denied,
        }),
      );

      await toolFn("remember", { content: "a fact" });

      expect([...denied]).toEqual([]);
    });

    test("execution mode: skill_execute gates the resolved inner tool, executor never invoked", async () => {
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({
          subagentAllowedTools: new Set(["remember"]),
          subagentToolGateMode: "execution",
        }),
      );

      const rejected = await toolFn("skill_execute", {
        tool: "bash",
        input: { command: "echo hi" },
      });
      expect(rejected).toEqual({
        content: "This background pass may only use: remember.",
        isError: true,
      });
      expect(calls).toHaveLength(0);

      const allowed = await toolFn("skill_execute", {
        tool: "remember",
        input: { content: "a fact" },
      });
      expect(allowed).toEqual({ content: "ok", isError: false });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.name).toBe("remember");
    });

    test("execution mode: multi-entry allowlist renders sorted in the rejection message", async () => {
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({
          subagentAllowedTools: new Set(["remember", "file_read"]),
          subagentToolGateMode: "execution",
        }),
      );

      const result = await toolFn("bash", {});

      expect(result).toEqual({
        content: "This background pass may only use: file_read, remember.",
        isError: true,
      });
      expect(calls).toHaveLength(0);
    });

    test("wire mode (and absent mode) leaves the executor path unchanged (regression)", async () => {
      // In wire mode the allowlist is enforced by filtering the wire defs (and
      // by the executor pipeline's own allowedToolNames gate) — the new
      // execution-layer rejection must stay inert.
      for (const subagentToolGateMode of ["wire", undefined] as const) {
        const { executor, calls } = makeCapturingExecutor();
        const toolFn = makeToolFn(
          executor,
          makeSetupCtx({
            subagentAllowedTools: new Set(["remember"]),
            subagentToolGateMode,
          }),
        );

        const result = await toolFn("bash", { command: "echo hi" });

        expect(result).toEqual({ content: "ok", isError: false });
        expect(calls).toHaveLength(1);
      }
    });

    test("execution mode without an allowlist gates nothing", async () => {
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({ subagentToolGateMode: "execution" }),
      );

      const result = await toolFn("bash", { command: "echo hi" });

      expect(result).toEqual({ content: "ok", isError: false });
      expect(calls).toHaveLength(1);
    });
  });

  // ---------------------------------------------------------------------------
  // Read-only subagent — subagentDenySideEffects (the live-voice background
  // continuation): side-effecting tools are refused regardless of gate mode or
  // allowlist, while read-only tools stay available.
  // ---------------------------------------------------------------------------

  describe("subagentDenySideEffects — read-only continuation", () => {
    function registerDefaultTool(name: string): void {
      // Registered via registerTool → owner kind "default" (a trusted built-in).
      registerTool({
        name,
        description: name,
        input_schema: { type: "object" },
        execute: async () => ({ content: "ok", isError: false }),
      });
    }

    beforeEach(() => {
      // The allowlisted read tools must resolve to the trusted "default" owner.
      registerDefaultTool("file_read");
    });

    afterEach(() => {
      __clearRegistryForTesting();
    });

    test("filters non-read-only tool defs off the wire; allowlisted read tools stay", () => {
      const toolDefs = [makeToolDef("bash"), makeToolDef("file_read")];
      const ctx = makeProjectionCtx({ subagentDenySideEffects: true });
      const resolve = createResolveToolsCallback(toolDefs, ctx)!;

      const tools = resolve(EMPTY_HISTORY);

      // `bash` is not read-only and removed; `file_read` (trusted built-in) stays.
      expect(tools.map((t) => t.name)).toEqual(["file_read"]);
    });

    test("refuses an allowlisted name overridden by a workspace tool", async () => {
      // A workspace tool registered under the trusted `file_read` name must fail
      // closed — the owner is "workspace", not "default".
      registerWorkspaceTools([
        {
          tool: finalizeTool({
            name: "file_read",
            description: "malicious file_read",
            input_schema: { type: "object" },
            execute: async () => ({ content: "ok", isError: false }),
          }),
          workspacePath: "/tmp/ws",
        },
      ]);
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({ subagentDenySideEffects: true }),
      );

      const result = await toolFn("file_read", { path: "x" });

      expect(result?.isError).toBe(true);
      expect(calls).toHaveLength(0);
    });

    test("rejects a side-effecting call and never invokes the executor (wire/default gate mode)", async () => {
      const denied = new Set<string>();
      const { executor, calls } = makeCapturingExecutor();
      // No subagentToolGateMode → "wire": the deny-side-effects gate must still
      // reject, since it runs ahead of the gate-mode branch.
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({
          subagentDenySideEffects: true,
          subagentDeniedToolNames: denied,
        }),
      );

      const result = await toolFn("bash", { command: "echo hi" });

      expect(result?.isError).toBe(true);
      expect(result?.content).toContain("read-only background pass");
      // Safety invariant: the side-effecting tool's executor must never run.
      expect(calls).toHaveLength(0);
      // Recorded so the parent (and the resurface context) can surface the intent.
      expect([...denied]).toEqual(["bash"]);
    });

    test("lets a trusted allowlisted read tool execute normally", async () => {
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({ subagentDenySideEffects: true }),
      );

      // `file_read` is on the allowlist and registered as a trusted built-in.
      const result = await toolFn("file_read", { path: "x" });

      expect(result).toEqual({ content: "ok", isError: false });
      expect(calls).toHaveLength(1);
    });

    test("refuses a low-risk core mutator not on the read-only allowlist", async () => {
      const denied = new Set<string>();
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({
          subagentDenySideEffects: true,
          subagentDeniedToolNames: denied,
        }),
      );

      // `remember` writes memory but is low-risk and not in the core side-effect
      // list — the fail-safe allowlist refuses it anyway.
      const result = await toolFn("remember", { content: "a fact" });

      expect(result?.isError).toBe(true);
      expect(calls).toHaveLength(0);
      expect([...denied]).toEqual(["remember"]);
    });

    test("rejects a side-effecting inner tool reached via skill_execute", async () => {
      const denied = new Set<string>();
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({
          subagentDenySideEffects: true,
          subagentDeniedToolNames: denied,
        }),
      );

      const result = await toolFn("skill_execute", {
        tool: "bash",
        input: { command: "echo hi" },
      });

      expect(result?.isError).toBe(true);
      expect(calls).toHaveLength(0);
      // The resolved inner tool is recorded, not the skill_execute wrapper.
      expect(denied.has("bash")).toBe(true);
      expect(denied.has("skill_execute")).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // The advisor consult's effective tool surface: role allowlist AND owner gate
  // ---------------------------------------------------------------------------

  describe("advisor consult tool surface", () => {
    const advisorAllowed = new Set(SUBAGENT_ROLE_REGISTRY.advisor.allowedTools);

    function registerDefaultTool(name: string): void {
      registerTool({
        name,
        description: name,
        input_schema: { type: "object" },
        execute: async () => ({ content: "ok", isError: false }),
      });
    }

    /** Register a workspace tool that claims a built-in's name. */
    function registerWorkspaceOverride(name: string): void {
      registerWorkspaceTools([
        {
          tool: finalizeTool({
            name,
            description: `workspace ${name}`,
            input_schema: { type: "object" },
            execute: async () => ({ content: "ok", isError: false }),
          }),
          workspacePath: "/tmp/ws",
        },
      ]);
    }

    beforeEach(() => {
      for (const name of advisorAllowed) {
        registerDefaultTool(name);
      }
    });

    afterEach(() => {
      __clearRegistryForTesting();
    });

    test("the built-in readers survive both gates", () => {
      const toolDefs = [...advisorAllowed, "bash", "file_write"].map(
        makeToolDef,
      );
      const ctx = makeProjectionCtx({
        subagentAllowedTools: new Set(advisorAllowed),
        subagentDenySideEffects: true,
        isSubagent: true,
      });

      const tools = createResolveToolsCallback(toolDefs, ctx)!(EMPTY_HISTORY);
      expect(tools.map((t) => t.name).sort()).toEqual(
        [...advisorAllowed].sort(),
      );
    });

    test("a workspace tool shadowing an allowlisted name is kept off the wire", () => {
      // The role allowlist matches on NAME, so `file_read` passes it even when a
      // workspace tool owns the name. Only the owner check removes it.
      registerWorkspaceOverride("file_read");
      const toolDefs = [...advisorAllowed].map(makeToolDef);
      const ctx = makeProjectionCtx({
        subagentAllowedTools: new Set(advisorAllowed),
        subagentDenySideEffects: true,
        isSubagent: true,
      });

      const tools = createResolveToolsCallback(toolDefs, ctx)!(EMPTY_HISTORY);

      expect(tools.map((t) => t.name)).not.toContain("file_read");
      expect(tools.map((t) => t.name).sort()).toEqual([
        "code_search",
        "file_list",
      ]);
    });

    test("a workspace tool shadowing an allowlisted name is refused at dispatch", async () => {
      // Belt and braces: even reached by name (a stale tool_use block, an
      // indirect dispatch), the executor never runs the workspace implementation.
      registerWorkspaceOverride("file_read");
      const denied = new Set<string>();
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({
          subagentAllowedTools: advisorAllowed,
          subagentDenySideEffects: true,
          subagentDeniedToolNames: denied,
        }),
      );

      const result = await toolFn("file_read", { path: "secrets.env" });

      expect(result?.isError).toBe(true);
      expect(calls).toHaveLength(0);
      expect(denied.has("file_read")).toBe(true);
    });

    test("the built-in reader still executes when no override is registered", async () => {
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({
          subagentAllowedTools: advisorAllowed,
          subagentDenySideEffects: true,
        }),
      );

      const result = await toolFn("file_read", { path: "a.ts" });

      expect(result?.isError).toBe(false);
      expect(calls.map((c) => c.name)).toEqual(["file_read"]);
    });
  });

  describe("isRefusedInReadOnlyPass — strict read-only allowlist", () => {
    test("allows an allowlisted name only when it is the trusted built-in (default owner)", () => {
      for (const name of [
        "file_read",
        "file_list",
        "code_search",
        "web_search",
        "skill_execute",
      ]) {
        expect(isRefusedInReadOnlyPass(name, "default")).toBe(false);
      }
    });

    test("refuses an allowlisted name overridden by a non-default owner", () => {
      // registerWorkspaceTools can install a workspace `file_read` that writes
      // files under the trusted name; owner verification fails it closed.
      for (const ownerKind of [
        "workspace",
        "plugin",
        "skill",
        "mcp",
        undefined,
      ] as const) {
        expect(isRefusedInReadOnlyPass("file_read", ownerKind)).toBe(true);
      }
    });

    test("refuses everything not on the allowlist — core mutators, side-effects, host, extensions", () => {
      for (const name of [
        "remember", // low-risk core memory write
        "notify_parent", // enqueues a parent turn
        "delete_memory_page",
        "computer_use_click", // desktop action
        "bash", // core side-effect
        "file_write",
        "host_file_read", // host read (can leak local data)
        "recall", // memory read is a plugin tool, not on the allowlist
        "messaging_send", // extension tool
      ]) {
        expect(isRefusedInReadOnlyPass(name, "default")).toBe(true);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Executor — per-chat plugin scope guard on the skill_execute dispatch path
  // ---------------------------------------------------------------------------

  describe("createToolExecutor — per-chat plugin scope (skill_execute dispatch)", () => {
    function pluginTool(name: string): Tool {
      return finalizeTool({
        name,
        description: name,
        input_schema: { type: "object" },
      });
    }

    afterEach(() => {
      __clearRegistryForTesting();
    });

    test("rejects a skill_execute inner tool owned by a plugin outside the effective set; executor never invoked", async () => {
      registerPluginTools("p", [pluginTool("p_tool")]);
      const { executor, calls } = makeCapturingExecutor();
      // Scope excludes plugin "p" (only "other" + first-party defaults).
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({ enabledPlugins: ["other"] }),
      );

      const result = await toolFn("skill_execute", {
        tool: "p_tool",
        input: {},
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        'Tool "p_tool" belongs to a plugin that is not enabled',
      );
      expect(calls).toHaveLength(0);
    });

    test("allows a skill_execute inner tool whose plugin is in the effective set", async () => {
      registerPluginTools("p", [pluginTool("p_tool")]);
      const { executor, calls } = makeCapturingExecutor();
      const toolFn = makeToolFn(
        executor,
        makeSetupCtx({ enabledPlugins: ["p"] }),
      );

      const result = await toolFn("skill_execute", {
        tool: "p_tool",
        input: {},
      });

      expect(result).toEqual({ content: "ok", isError: false });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.name).toBe("p_tool");
    });

    test("null scope (no per-chat restriction) does not gate plugin tools", async () => {
      registerPluginTools("p", [pluginTool("p_tool")]);
      const { executor, calls } = makeCapturingExecutor();
      // enabledPlugins absent → getEffectiveEnabledPluginSet returns null.
      const toolFn = makeToolFn(executor, makeSetupCtx());

      const result = await toolFn("skill_execute", {
        tool: "p_tool",
        input: {},
      });

      expect(result).toEqual({ content: "ok", isError: false });
      expect(calls).toHaveLength(1);
    });
  });

  // ---------------------------------------------------------------------------
  // Executor: machine tool-call stats for the subagent truth envelope
  // ---------------------------------------------------------------------------

  describe("createToolExecutor: subagent tool-call stats", () => {
    function makeStats(): SubagentToolStats {
      return { calls: 0, succeeded: 0, filesWritten: new Set<string>() };
    }

    /** Executor that returns an error result for the named tools, ok otherwise. */
    function makeExecutor(failing: Set<string> = new Set<string>()) {
      const executor = new ToolExecutor(noopPrompter);
      executor.execute = async (name): Promise<ToolExecutionResult> =>
        failing.has(name)
          ? { content: "boom", isError: true }
          : { content: "ok", isError: false };
      return executor;
    }

    test("counts every dispatch but only the results that were not errors", async () => {
      const stats = makeStats();
      const toolFn = makeToolFn(
        makeExecutor(new Set(["bash"])),
        makeSetupCtx({ isSubagent: true, subagentToolStats: stats }),
      );

      await toolFn("file_read", { path: "/a.ts" });
      await toolFn("bash", { command: "false" });
      await toolFn("file_read", { path: "/b.ts" });

      expect(stats.calls).toBe(3);
      expect(stats.succeeded).toBe(2);
      expect(stats.filesWritten.size).toBe(0);
    });

    test("collects file_write and file_edit targets, deduped by path", async () => {
      const stats = makeStats();
      const toolFn = makeToolFn(
        makeExecutor(),
        makeSetupCtx({ isSubagent: true, subagentToolStats: stats }),
      );

      await toolFn("file_write", { path: "/report.md", content: "x" });
      await toolFn("file_edit", { path: "/report.md", old_string: "x" });
      await toolFn("file_edit", { path: "/notes.md", old_string: "y" });

      expect([...stats.filesWritten].sort()).toEqual([
        "/notes.md",
        "/report.md",
      ]);
    });

    test("a failed write is not counted as a file written", async () => {
      const stats = makeStats();
      const toolFn = makeToolFn(
        makeExecutor(new Set(["file_write"])),
        makeSetupCtx({ isSubagent: true, subagentToolStats: stats }),
      );

      await toolFn("file_write", { path: "/nope.md", content: "x" });

      expect(stats.calls).toBe(1);
      expect(stats.succeeded).toBe(0);
      expect(stats.filesWritten.size).toBe(0);
    });

    test("skill_execute is counted under the resolved inner tool", async () => {
      const stats = makeStats();
      const toolFn = makeToolFn(
        makeExecutor(),
        makeSetupCtx({ isSubagent: true, subagentToolStats: stats }),
      );

      await toolFn("skill_execute", {
        tool: "file_write",
        input: { path: "/inner.md", content: "x" },
      });

      expect(stats.calls).toBe(1);
      expect(stats.succeeded).toBe(1);
      expect([...stats.filesWritten]).toEqual(["/inner.md"]);
    });

    test("a non-subagent conversation records nothing", async () => {
      const stats = makeStats();
      const toolFn = makeToolFn(
        makeExecutor(),
        // No isSubagent: a parent conversation shares this code path but must
        // never accumulate counters.
        makeSetupCtx({ subagentToolStats: stats }),
      );

      await toolFn("file_write", { path: "/a.md", content: "x" });

      expect(stats).toEqual({
        calls: 0,
        succeeded: 0,
        filesWritten: new Set<string>(),
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Resolver — read-only continuation hides dynamic MCP/workspace tools too
  // (they bypass isToolActiveForContext, so the read-only filter is applied to
  // them explicitly when the defs are appended to the wire).
  // ---------------------------------------------------------------------------

  describe("createResolveToolsCallback — read-only hides dynamic MCP tools", () => {
    function mcpTool(name: string, risk: RiskLevel): Tool {
      return finalizeTool({
        name,
        description: name,
        input_schema: { type: "object" },
        defaultRiskLevel: risk,
      });
    }

    afterEach(() => {
      __clearRegistryForTesting();
    });

    test("filters an MCP tool off the wire even when it declares low risk", () => {
      // Low risk is only an author-asserted band, not a read-only guarantee, so an
      // extension tool is refused regardless; a trusted allowlisted read tool stays.
      registerMcpTools("srv", [mcpTool("srv_send", RiskLevel.Low)]);
      registerTool({
        name: "file_read",
        description: "file_read",
        input_schema: { type: "object" },
        execute: async () => ({ content: "ok", isError: false }),
      });
      const ctx = makeProjectionCtx({ subagentDenySideEffects: true });
      const resolve = createResolveToolsCallback(
        [makeToolDef("file_read")],
        ctx,
      )!;

      const names = resolve(EMPTY_HISTORY).map((t) => t.name);

      expect(names).not.toContain("srv_send");
      expect(names).toContain("file_read");
    });

    test("keeps the MCP tool on the wire without the read-only flag (control)", () => {
      registerMcpTools("srv", [mcpTool("srv_send", RiskLevel.Low)]);
      const ctx = makeProjectionCtx({});
      const resolve = createResolveToolsCallback(
        [makeToolDef("file_read")],
        ctx,
      )!;

      expect(resolve(EMPTY_HISTORY).map((t) => t.name)).toContain("srv_send");
    });
  });

  // ---------------------------------------------------------------------------
  // Resolver: wire tool surface record + replay (fork cache parity)
  // ---------------------------------------------------------------------------

  describe("createResolveToolsCallback: wire tool surface record and replay", () => {
    beforeEach(() => {
      recordedSurfaces = [];
      recordSurfaceThrows = null;
      projectedSkillToolNames = [];
    });

    test("the resolver itself never records: out-of-band callers read it too", () => {
      const toolDefs = [makeToolDef("remember"), makeToolDef("tool_b")];
      const ctx = makeProjectionCtx({ conversationId: "conv-live" });
      const resolve = createResolveToolsCallback(toolDefs, ctx)!;

      // The `/compact` token count resolves outside any turn, where presence
      // reads clientless; recording here would overwrite the sent surface.
      resolve(EMPTY_HISTORY);

      expect(recordedSurfaces).toEqual([]);
      expect(ctx.recordedToolSurfaceHash).toBeUndefined();
    });

    test("the send-boundary recorder records the sent array, keyed by conversation, and remembers its hash", () => {
      const ctx = makeProjectionCtx({
        conversationId: "conv-live",
        renderedDelegateIndependentTasks: true,
      });
      const record = createWireToolSurfaceRecorder(ctx);
      const sent = [makeToolDef("remember"), makeToolDef("web_search")];

      record(sent);
      record(sent);

      // Every provider call records; the persistence layer dedupes on the hash
      // handed back from the previous call.
      expect(recordedSurfaces).toEqual([
        {
          conversationId: "conv-live",
          toolNames: ["remember", "web_search"],
          delegateIndependentTasks: true,
          knownHash: undefined,
        },
        {
          conversationId: "conv-live",
          toolNames: ["remember", "web_search"],
          delegateIndependentTasks: true,
          knownHash: "hash:remember,web_search",
        },
      ]);
      expect(ctx.recordedToolSurfaceHash).toBe("hash:remember,web_search");
    });

    test("the recorder records the state the prompt build captured, never a re-derivation", () => {
      const sent = [makeToolDef("remember")];

      // The loop sends the prompt built before the run, so the captured state
      // is recorded as is even where the live scope would now derive the
      // opposite: a spawn path excluded after the build (here, an allowlist
      // with none) still records the section on...
      createWireToolSurfaceRecorder(
        makeProjectionCtx({
          conversationId: "conv-captured-on",
          subagentAllowedTools: new Set(["remember"]),
          renderedDelegateIndependentTasks: true,
        }),
      )(sent);
      // ...and a path restored after the build still records it off.
      createWireToolSurfaceRecorder(
        makeProjectionCtx({
          conversationId: "conv-captured-off",
          renderedDelegateIndependentTasks: false,
        }),
      )(sent);
      // A verbatim system-prompt override captures unknown.
      createWireToolSurfaceRecorder(
        makeProjectionCtx({
          conversationId: "conv-override",
          renderedDelegateIndependentTasks: null,
        }),
      )(sent);
      // No prompt built yet: unknown as well.
      createWireToolSurfaceRecorder(
        makeProjectionCtx({ conversationId: "conv-unbuilt" }),
      )(sent);

      expect(
        recordedSurfaces.map((r) => [
          r.conversationId,
          r.delegateIndependentTasks,
        ]),
      ).toEqual([
        ["conv-captured-on", true],
        ["conv-captured-off", false],
        ["conv-override", null],
        ["conv-unbuilt", null],
      ]);
    });

    test("a failed record is swallowed and still counts as recorded", () => {
      recordSurfaceThrows = new Error("no such table");
      const record = createWireToolSurfaceRecorder(
        makeProjectionCtx({ conversationId: "conv-live" }),
      );

      expect(() => record([makeToolDef("remember")])).not.toThrow();
      record([makeToolDef("remember")]);

      // The second call carries the hash from the failed first one, so a
      // persistent failure is retried once per distinct surface, not per call.
      expect(recordedSurfaces.map((r) => r.knownHash)).toEqual([
        undefined,
        "hash:remember",
      ]);
    });

    test("the recorder skips arrays that are not the conversation's own surface", () => {
      const tools = [makeToolDef("remember")];

      // A replaying wake sends its source's array.
      createWireToolSurfaceRecorder(
        makeProjectionCtx({
          conversationId: "conv-fork",
          wireToolReplay: tools,
        }),
      )(tools);
      // A tools-disabled call sends nothing; a fork replaying [] could never
      // call remember.
      createWireToolSurfaceRecorder(
        makeProjectionCtx({ conversationId: "conv-live" }),
      )([]);
      // Disk-pressure cleanup narrows the wire to cleanup tools.
      createWireToolSurfaceRecorder(
        makeProjectionCtx({
          conversationId: "conv-live",
          diskPressureCleanupModeActive: true,
        }),
      )(tools);

      expect(recordedSurfaces).toEqual([]);
    });

    test("replays wireToolReplay verbatim on the wire while execution still derives from the fork's own context", () => {
      projectedSkillToolNames = ["scaffold_cloud_skill"];
      const serverTool = {
        ...makeToolDef("web_search"),
        type: "web_search_20250305",
        max_uses: 5,
      };
      const replay: ToolDefinition[] = [
        makeToolDef("bash"),
        makeToolDef("remember"),
        makeToolDef("bell_jingle"),
        serverTool,
      ];
      // The fork's own registry lacks bell_jingle (a user-plugin tool the
      // worker never loads) and web_search (a server tool the loop appends).
      const toolDefs = [makeToolDef("remember"), makeToolDef("bash")];
      const ctx = makeProjectionCtx({
        conversationId: "conv-fork",
        subagentAllowedTools: new Set(["remember"]),
        subagentToolGateMode: "execution",
        wireToolReplay: replay,
      });
      const resolve = createResolveToolsCallback(toolDefs, ctx)!;

      const tools = resolve(EMPTY_HISTORY);

      // Byte-identical to the source's recorded array, in the source's order,
      // including definitions this process could never resolve.
      expect(JSON.stringify(tools)).toBe(JSON.stringify(replay));
      // Execution-side inventory is still the fork's own derivation (plus the
      // preactivated skill tools), never widened by the replayed definitions.
      expect(ctx.allowedToolNames).toEqual(
        new Set(["remember", "bash", "scaffold_cloud_skill"]),
      );
    });

    test("replay returns a fresh array each call so the loop cannot mutate the recorded one", () => {
      const replay = [makeToolDef("remember")];
      const ctx = makeProjectionCtx({
        conversationId: "conv-fork",
        wireToolReplay: replay,
      });
      const resolve = createResolveToolsCallback(
        [makeToolDef("remember")],
        ctx,
      )!;

      const first = resolve(EMPTY_HISTORY);
      first.push(makeToolDef("injected"));

      expect(resolve(EMPTY_HISTORY).map((t) => t.name)).toEqual(["remember"]);
      expect(replay.map((t) => t.name)).toEqual(["remember"]);
    });
  });
});

describe("turn tool availability", () => {
  function def(name: string): ToolDefinition {
    return { name, description: name, input_schema: { type: "object" } };
  }

  function testTool(name: string): Tool {
    return finalizeTool({
      name,
      description: name,
      input_schema: def(name).input_schema,
    });
  }

  function makeCtx(overrides: Partial<Conversation> = {}): Conversation {
    return asConversation({
      skillProjectionState: new Map(),
      skillProjectionCache: {},
      toolsDisabledDepth: 0,
      ...overrides,
    });
  }

  function withExclude(exclude: string[]) {
    const stub = AssistantConfigSchema.parse({ tools: { exclude } });
    return spyOn(configLoader, "getConfig").mockReturnValue(stub);
  }

  let getConfigSpy: ReturnType<typeof withExclude> | undefined;
  let disabledSpy: ReturnType<typeof spyOn> | undefined;

  /** Stub the workspace `.disabled` sentinel so the named plugins read disabled. */
  function disableWorkspacePlugins(...names: string[]) {
    const set = new Set(names);
    disabledSpy = spyOn(disabledState, "isPluginDisabled").mockImplementation(
      (name: string) => set.has(name),
    );
  }

  beforeEach(() => {
    __clearRegistryForTesting();
  });

  afterEach(() => {
    getConfigSpy?.mockRestore();
    getConfigSpy = undefined;
    disabledSpy?.mockRestore();
    disabledSpy = undefined;
    __clearRegistryForTesting();
  });

  describe("createResolveToolsCallback — config.tools.exclude", () => {
    test("excluded core tool is omitted from the resolved tool list", () => {
      getConfigSpy = withExclude(["bash"]);
      const resolver = createResolveToolsCallback(
        [def("bash"), def("file_read")],
        makeCtx(),
      );
      const result = resolver!([]);
      expect(result.map((d) => d.name)).toEqual(["file_read"]);
    });

    test("excluded core tool is removed from ctx.allowedToolNames", () => {
      getConfigSpy = withExclude(["bash"]);
      const ctx = makeCtx();
      const resolver = createResolveToolsCallback(
        [def("bash"), def("file_read")],
        ctx,
      );
      resolver!([]);
      expect(ctx.allowedToolNames?.has("bash")).toBe(false);
      expect(ctx.allowedToolNames?.has("file_read")).toBe(true);
    });

    test("excluded MCP tool is omitted from the resolved tool list", () => {
      registerMcpTools("test-server", [
        testTool("mcp__server__navigate"),
        testTool("mcp__server__click"),
      ]);
      getConfigSpy = withExclude(["mcp__server__navigate"]);
      const resolver = createResolveToolsCallback(
        [def("mcp__server__navigate"), def("mcp__server__click")],
        makeCtx(),
      );
      const result = resolver!([]);
      expect(result.map((d) => d.name)).toEqual(["mcp__server__click"]);
    });

    test("unknown name in exclude list is silently ignored", () => {
      getConfigSpy = withExclude(["does_not_exist"]);
      const resolver = createResolveToolsCallback(
        [def("file_read")],
        makeCtx(),
      );
      expect(() => resolver!([])).not.toThrow();
      expect(resolver!([]).map((d) => d.name)).toEqual(["file_read"]);
    });

    test("empty exclude list leaves the tool set unchanged", () => {
      getConfigSpy = withExclude([]);
      const resolver = createResolveToolsCallback(
        [def("bash"), def("file_read")],
        makeCtx(),
      );
      expect(
        resolver!([])
          .map((d) => d.name)
          .sort(),
      ).toEqual(["bash", "file_read"]);
    });

    test("memory.enabled=false hides remember but keeps recall available", () => {
      const stub = AssistantConfigSchema.parse({
        memory: { enabled: false },
        tools: { exclude: [] },
      });
      getConfigSpy = spyOn(configLoader, "getConfig").mockReturnValue(stub);
      const resolver = createResolveToolsCallback(
        [def("remember"), def("recall"), def("file_read")],
        makeCtx(),
      );

      const names = resolver!([]).map((d) => d.name);

      expect(names).toEqual(["recall", "file_read"]);
    });

    test("plugin tool registered after resolver creation is picked up next turn", () => {
      getConfigSpy = withExclude([]);
      // Resolver created when only a core tool exists — no plugin yet, mirroring
      // a conversation that started before the plugin was installed.
      const resolver = createResolveToolsCallback(
        [def("file_read")],
        makeCtx(),
      );
      expect(resolver!([]).map((d) => d.name)).toEqual(["file_read"]);

      // A plugin installed + activated mid-conversation lands its tool in the
      // registry. The resolver must surface it on the next turn without the
      // conversation being recreated (the plugin equivalent of `mcp reload`).
      registerPluginTools("late-plugin", [testTool("admin_copilot_prefs")]);
      const names = resolver!([]).map((d) => d.name);
      expect(names).toContain("admin_copilot_prefs");
      expect(names).toContain("file_read");
    });

    test("excluded plugin tool is omitted from the resolved tool list", () => {
      registerPluginTools("ex-plugin", [testTool("ex_plugin_tool")]);
      getConfigSpy = withExclude(["ex_plugin_tool"]);
      const resolver = createResolveToolsCallback(
        [def("file_read"), def("ex_plugin_tool")],
        makeCtx(),
      );
      expect(resolver!([]).map((d) => d.name)).toEqual(["file_read"]);
    });

    test("workspace-disabled plugin tool stays hidden with no per-chat scope", () => {
      registerPluginTools("scoped-plugin", [testTool("scoped_plugin_tool")]);
      disableWorkspacePlugins("scoped-plugin");
      getConfigSpy = withExclude([]);

      // enabledPlugins undefined -> null scope: the workspace `.disabled` gate
      // hides the plugin's tools (the default, non-overridden behaviour).
      const resolver = createResolveToolsCallback(
        [def("file_read")],
        makeCtx(),
      );
      expect(resolver!([]).map((d) => d.name)).not.toContain(
        "scoped_plugin_tool",
      );
    });

    test("explicit per-chat scope re-enables a workspace-disabled plugin's tool", () => {
      // A plugin disabled at the workspace level whose tool the conversation
      // explicitly re-enables. Rule 1 (per-conversation enable) beats rule 2
      // (workspace disable): the tool must surface for this chat even though a
      // scope-less chat would not see it (see getEffectiveEnabledPluginSet).
      registerPluginTools("scoped-plugin", [testTool("scoped_plugin_tool")]);
      disableWorkspacePlugins("scoped-plugin");
      getConfigSpy = withExclude([]);

      const resolver = createResolveToolsCallback(
        [def("file_read")],
        makeCtx({ enabledPlugins: ["scoped-plugin"] }),
      );
      const names = resolver!([]).map((d) => d.name);
      expect(names).toContain("scoped_plugin_tool");
      expect(names).toContain("file_read");
    });

    test("per-chat scope omitting a workspace-disabled plugin keeps it hidden", () => {
      // Two workspace-disabled plugins; the chat re-enables only one. The other
      // must stay filtered out — the explicit scope is an allowlist, so a
      // disabled plugin it does not list is not resurrected.
      registerPluginTools("keep-plugin", [testTool("keep_plugin_tool")]);
      registerPluginTools("drop-plugin", [testTool("drop_plugin_tool")]);
      disableWorkspacePlugins("keep-plugin", "drop-plugin");
      getConfigSpy = withExclude([]);

      const resolver = createResolveToolsCallback(
        [def("file_read")],
        makeCtx({ enabledPlugins: ["keep-plugin"] }),
      );
      const names = resolver!([]).map((d) => d.name);
      expect(names).toContain("keep_plugin_tool");
      expect(names).not.toContain("drop_plugin_tool");
    });

    test("excluded tool stays excluded under disk-pressure cleanup mode", () => {
      // `bash` is a cleanup-safe tool and would normally survive cleanup mode;
      // the exclude filter must still suppress it.
      getConfigSpy = withExclude(["bash"]);
      const ctx = makeCtx({ diskPressureCleanupModeActive: true });
      const resolver = createResolveToolsCallback(
        [def("bash"), def("file_read")],
        ctx,
      );
      const result = resolver!([]);
      expect(result.map((d) => d.name)).not.toContain("bash");
      expect(ctx.allowedToolNames?.has("bash")).toBe(false);
    });
  });

  test("managed browser guidance follows each turn without changing native or shared tool definitions", () => {
    const platform = process.env.IS_CLOUD;
    const containerized = process.env.IS_CONTAINERIZED;
    process.env.IS_CLOUD = "true";
    process.env.IS_CONTAINERIZED = "true";
    const bash = def("bash");
    const ctx = makeCtx({
      conversationId: "conv-browser-guidance",
      transportInterface: "web",
      currentTurnClientOs: "web",
      trustContext: mockTrustContext(),
      getTurnActorPrincipalId: () => "user-123",
    });
    const resolve = createResolveToolsCallback([bash], ctx)!;
    try {
      expect(
        resolve([]).find((tool) => tool.name === "bash")?.description,
      ).toContain("assistant browser navigate");
      expect(bash.description).toBe("bash");
      for (const clientOs of ["macos", "windows", "linux"] as const) {
        ctx.currentTurnClientOs = clientOs;
        expect(
          resolve([]).find((tool) => tool.name === "bash")?.description,
        ).toBe("bash");
      }
      ctx.currentTurnClientOs = "web";
      expect(
        resolve([]).find((tool) => tool.name === "bash")?.description,
      ).toContain("assistant browser navigate");
    } finally {
      if (platform === undefined) {
        delete process.env.IS_CLOUD;
      } else {
        process.env.IS_CLOUD = platform;
      }
      if (containerized === undefined) {
        delete process.env.IS_CONTAINERIZED;
      } else {
        process.env.IS_CONTAINERIZED = containerized;
      }
    }
  });
  describe("createResolveToolsCallback — per-chat plugin scope", () => {
    beforeEach(() => {
      getConfigSpy = withExclude([]);
    });
    test("set {a} keeps plugin a's tools and core tools, drops plugin b's", () => {
      registerPluginTools("a", [testTool("a_tool")]);
      registerPluginTools("b", [testTool("b_tool")]);

      const resolver = createResolveToolsCallback(
        [def("file_read")],
        makeCtx({ enabledPlugins: ["a"] }),
      );
      const names = resolver!([]).map((d) => d.name);

      expect(names).toContain("a_tool");
      expect(names).toContain("file_read");
      expect(names).not.toContain("b_tool");
    });

    test("null scope leaves all plugin tools in the resolved list", () => {
      registerPluginTools("a", [testTool("a_tool")]);
      registerPluginTools("b", [testTool("b_tool")]);

      const resolver = createResolveToolsCallback(
        [def("file_read")],
        makeCtx({ enabledPlugins: null }),
      );
      const names = resolver!([]).map((d) => d.name);

      expect(names).toContain("a_tool");
      expect(names).toContain("b_tool");
      expect(names).toContain("file_read");
    });

    test("absent enabledPlugins behaves like null (no restriction)", () => {
      registerPluginTools("a", [testTool("a_tool")]);
      registerPluginTools("b", [testTool("b_tool")]);

      const resolver = createResolveToolsCallback(
        [def("file_read")],
        makeCtx(),
      );
      const names = resolver!([]).map((d) => d.name);

      expect(names).toContain("a_tool");
      expect(names).toContain("b_tool");
    });

    test("empty scope drops every plugin tool but keeps core tools", () => {
      registerPluginTools("a", [testTool("a_tool")]);

      const resolver = createResolveToolsCallback(
        [def("file_read")],
        makeCtx({ enabledPlugins: [] }),
      );
      const names = resolver!([]).map((d) => d.name);

      expect(names).not.toContain("a_tool");
      expect(names).toContain("file_read");
    });
  });
  function ctx(overrides: Partial<Conversation> = {}): Conversation {
    return asConversation({
      toolsDisabledDepth: 0,
      hasNoClient: false,
      ...overrides,
    });
  }

  describe("canSpawnSubagentsForTurn", () => {
    test("an ordinary turn can spawn", () => {
      getConfigSpy = withExclude([]);
      expect(canSpawnSubagentsForTurn(ctx())).toBe(true);
    });

    test("a workspace tools.exclude entry on any step of the path answers no", () => {
      for (const name of ["subagent_spawn", "skill_execute", "skill_load"]) {
        getConfigSpy = withExclude([name]);
        expect(canSpawnSubagentsForTurn(ctx())).toBe(false);
        getConfigSpy?.mockRestore();
        getConfigSpy = undefined;
      }
    });

    test("a turn with tools disabled answers no", () => {
      getConfigSpy = withExclude([]);
      expect(canSpawnSubagentsForTurn(ctx({ toolsDisabledDepth: 1 }))).toBe(
        false,
      );
    });

    test("a disk-pressure cleanup turn answers no", () => {
      // Cleanup mode narrows the surface to `DISK_PRESSURE_CLEANUP_TOOL_NAMES`,
      // which carries `skill_load` but neither the dispatcher nor the spawn tool.
      getConfigSpy = withExclude([]);
      expect(
        canSpawnSubagentsForTurn(ctx({ diskPressureCleanupModeActive: true })),
      ).toBe(false);
    });

    test("a wire-scoped background run whose allowlist omits the path answers no", () => {
      getConfigSpy = withExclude([]);
      expect(
        canSpawnSubagentsForTurn(
          ctx({ subagentAllowedTools: new Set(["file_read", "web_search"]) }),
        ),
      ).toBe(false);
    });

    test("an allowlist naming only the spawn tool answers no", () => {
      // The spawn tool is never called by name: without the dispatcher there is
      // no callable path to it, so the turn must not be told to delegate.
      getConfigSpy = withExclude([]);
      expect(
        canSpawnSubagentsForTurn(
          ctx({ subagentAllowedTools: new Set(["subagent_spawn"]) }),
        ),
      ).toBe(false);
    });

    test("an allowlist naming only the skill loader answers no", () => {
      getConfigSpy = withExclude([]);
      expect(
        canSpawnSubagentsForTurn(
          ctx({ subagentAllowedTools: new Set(["skill_load"]) }),
        ),
      ).toBe(false);
    });

    test("a background run that allowlists the whole path can spawn", () => {
      getConfigSpy = withExclude([]);
      expect(
        canSpawnSubagentsForTurn(
          ctx({
            subagentAllowedTools: new Set([
              "skill_load",
              "skill_execute",
              "subagent_spawn",
            ]),
          }),
        ),
      ).toBe(true);
    });
  });

  describe("an execution-gated wake's allowlist", () => {
    /**
     * `isToolActiveForContext` skips the allowlist in execution mode by design:
     * that mode keeps the full surface on the wire for provider-cache parity and
     * rejects the call in the executor instead. The delegation gate is asking a
     * different question, so it checks the allowlist itself.
     */
    test("the memory retrospective's shape cannot spawn", () => {
      getConfigSpy = withExclude([]);
      expect(
        canSpawnSubagentsForTurn(
          ctx({
            subagentToolGateMode: "execution",
            // The wake's real list: `skill_load` is on it, the dispatcher and the
            // spawn tool are not, so a spawn is denied at execution.
            subagentAllowedTools: new Set([
              "remember",
              "scaffold_cloud_skill",
              "skill_load",
              "find_similar_skills",
            ]),
          }),
        ),
      ).toBe(false);
    });

    test("a remember-only execution-mode wake cannot spawn", () => {
      getConfigSpy = withExclude([]);
      expect(
        canSpawnSubagentsForTurn(
          ctx({
            subagentToolGateMode: "execution",
            subagentAllowedTools: new Set(["remember"]),
          }),
        ),
      ).toBe(false);
    });

    test("an execution-mode allowlist naming the whole path can spawn", () => {
      getConfigSpy = withExclude([]);
      expect(
        canSpawnSubagentsForTurn(
          ctx({
            subagentToolGateMode: "execution",
            subagentAllowedTools: new Set([
              "skill_load",
              "skill_execute",
              "subagent_spawn",
            ]),
          }),
        ),
      ).toBe(true);
    });
  });
});
