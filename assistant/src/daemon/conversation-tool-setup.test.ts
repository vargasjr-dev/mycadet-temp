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

import {
  asConversation,
  mockChannelCapabilities,
} from "../__tests__/helpers/mock-conversation.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import * as configLoader from "../config/loader.js";
import { shouldUseVirtualDesktop } from "../desktop/virtual-desktop-feature.js";
import type { ProxyApprovalRequest } from "../outbound-proxy/index.js";
import { PermissionPrompter } from "../permissions/prompter.js";
import { SecretPrompter } from "../permissions/secret-prompter.js";
import * as bindingStore from "../persistence/external-conversation-store.js";
import { CONSOLIDATION_ALLOWED_TOOLS } from "../plugins/defaults/memory/substrate/consolidation-tool-surface.js";
import type { Message } from "../providers/types.js";
import {
  setBroadcastOverrideForTesting,
  setHubClientsForTesting,
} from "../runtime/assistant-event-hub.js";
import { ToolExecutor } from "../tools/executor.js";
import {
  __resetRegistryForTesting,
  getAllToolDefinitions,
  initializeTools,
} from "../tools/registry.js";
import { ToolDefinition } from "../tools/tool-types.js";
import type { ToolContext, ToolExecutionResult } from "../tools/types.js";
import type { Conversation } from "./conversation.js";
import type { ChannelCapabilities } from "./conversation-assembly-types.js";
import { createSurfaceMutex } from "./conversation-surfaces.js";
import {
  createProxyApprovalCallback,
  createResolveToolsCallback,
  createToolExecutor,
  resolveConversationAttribution,
  SUBAGENT_ONLY_TOOL_NAMES,
} from "./conversation-tool-setup.js";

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
