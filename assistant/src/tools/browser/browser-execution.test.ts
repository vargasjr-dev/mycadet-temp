/**
 * Tests for the target_client_id sticky-mode override in
 * acquireCdpClientWithMode (browser-execution.ts).
 *
 * Fix 1: when target_client_id is provided, the sticky backend kind
 * remembered from prior turns in the conversation must NOT be applied.
 * The factory must receive mode:"extension" so the request reaches the
 * host-browser proxy regardless of any prior local/cdp-inspect preference.
 */
import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import { z } from "zod";

import { useMemorySecureKeyMap } from "../../__tests__/helpers/secure-keys.js";
import { credentialKey } from "../../security/credential-key.js";
import * as secureKeysModule from "../../security/secure-keys.js";
import type { ToolContext } from "../types.js";
import { CdpError } from "./cdp-client/errors.js";
import type { GetCdpClientOptions } from "./cdp-client/factory.js";
import type { CdpClientKind, InternalBrowserMode } from "./cdp-client/types.js";

// ---------------------------------------------------------------------------
// Captured call state
// ---------------------------------------------------------------------------

interface CdpClientCallOpts {
  mode?: InternalBrowserMode;
  targetClientId?: string;
}

const getCdpClientCalls: CdpClientCallOpts[] = [];

function makeFakeScopedClient(kind: CdpClientKind, conversationId: string) {
  return {
    kind,
    conversationId,
    send: mock(async () => ({})),
    dispose: mock(() => {}),
  };
}

const getCdpClientMock = mock((ctx: ToolContext, opts?: CdpClientCallOpts) => {
  getCdpClientCalls.push({
    mode: opts?.mode,
    targetClientId: opts?.targetClientId,
  });
  return makeFakeScopedClient("extension", ctx.conversationId);
});

// ---------------------------------------------------------------------------
// Mutable sticky-kind control
// ---------------------------------------------------------------------------

let stickyKind: CdpClientKind | null = null;

const setPreferredBackendKindMock = mock(
  (_conversationId: string, _kind: CdpClientKind) => {},
);
const clearPreferredBackendKindMock = mock((_conversationId: string) => {});
const waitForExtensionClientMock = mock(
  async (_actor?: string, _targetClientId?: string) => true,
);

// ---------------------------------------------------------------------------
// Module mocks (must be declared before dynamic import)
// ---------------------------------------------------------------------------

// The attach suites need the mocked factory; the fill-credential suites
// drive a real LocalCdpClient over the fake CDP session, so the mock
// delegates to the real factory when factoryMocked is false. The real
// function values are captured BEFORE mock.module patches the namespace
// in place.
import * as cdpFactoryModule from "./cdp-client/factory.js";
const realCdpFactory = { ...cdpFactoryModule };
let factoryMocked = true;

mock.module("./cdp-client/factory.js", () => ({
  getCdpClient: (context: ToolContext, options?: GetCdpClientOptions) =>
    factoryMocked
      ? getCdpClientMock(context, options)
      : realCdpFactory.getCdpClient(context, options),
  buildCandidateList: (context: ToolContext, targetClientId?: string) =>
    factoryMocked
      ? []
      : realCdpFactory.buildCandidateList(context, targetClientId),
  isDesktopAutoCooldownActive: (cooldownMs: number) =>
    factoryMocked
      ? false
      : realCdpFactory.isDesktopAutoCooldownActive(cooldownMs),
}));

// Shared browser-manager mock state: the attach suites drive the sticky
// global, the fill-credential suites drive per-conversation maps and the
// snapshot-node-map storage.
const preferredBackendKinds = new Map<string, string>();
const snapshotBackendNodeMaps = new Map<string, Map<string, number>>();
let perConversationBackendKinds = false;

mock.module("./browser-manager.js", () => ({
  browserManager: {
    getPreferredBackendKind: (conversationId: string) =>
      perConversationBackendKinds
        ? (preferredBackendKinds.get(conversationId) ?? null)
        : stickyKind,
    setPreferredBackendKind: (conversationId: string, kind: CdpClientKind) => {
      if (perConversationBackendKinds) {
        preferredBackendKinds.set(conversationId, kind);
      } else {
        setPreferredBackendKindMock(conversationId, kind);
      }
    },
    clearPreferredBackendKind: (conversationId: string) => {
      if (perConversationBackendKinds) {
        preferredBackendKinds.delete(conversationId);
      } else {
        clearPreferredBackendKindMock(conversationId);
      }
    },
    storeSnapshotBackendNodeMap: (
      conversationId: string,
      map: Map<string, number>,
    ) => {
      snapshotBackendNodeMaps.set(conversationId, map);
    },
    clearSnapshotBackendNodeMap: (conversationId: string) => {
      snapshotBackendNodeMaps.delete(conversationId);
    },
    resolveSnapshotBackendNodeId: (conversationId: string, elementId: string) =>
      snapshotBackendNodeMaps.get(conversationId)?.get(elementId) ?? null,
    getOrCreateSessionPage: async () => mockPage,
    closeSessionPage: async () => {},
    closeAllPages: async () => {},
    isInteractive: () => false,
    supportsRouteInterception: false,
  },
}));

mock.module("../../daemon/host-browser-proxy.js", () => ({
  HostBrowserProxy: {
    get instance() {
      return {
        isAvailable: () => false,
        hasExtensionClient: () => false,
        waitForExtensionClient: waitForExtensionClientMock,
        request: () => Promise.reject(new Error("no extension")),
      };
    },
  },
}));

mock.module("./runtime-check.js", () => ({
  checkBrowserRuntime: async () => ({
    playwrightAvailable: true,
    chromiumInstalled: true,
    chromiumPath: "/tmp/chromium",
    error: null,
  }),
}));

// url-safety and metadata-store: the attach suites run them REAL; the
// fill-credential suites flip to the mocks. Real function values are
// captured before mock.module patches the namespaces in place.
import * as metadataStoreModule from "../credentials/metadata-store.js";
import * as urlSafetyModule from "../network/url-safety.js";
const realUrlSafety = { ...urlSafetyModule };
const realMetadataStore = { ...metadataStoreModule };
let urlSafetyMocked = false;
let metadataMocked = false;
let mockGetCredentialMetadata: (
  ...args: Parameters<typeof realMetadataStore.getCredentialMetadata>
) => ReturnType<typeof realMetadataStore.getCredentialMetadata>;

mock.module("../network/url-safety.js", () => ({
  parseUrl: (input: Parameters<typeof realUrlSafety.parseUrl>[0]) =>
    urlSafetyMocked ? null : realUrlSafety.parseUrl(input),
  isPrivateOrLocalHost: (
    url: Parameters<typeof realUrlSafety.isPrivateOrLocalHost>[0],
  ) => (urlSafetyMocked ? false : realUrlSafety.isPrivateOrLocalHost(url)),
  resolveHostAddresses: async (
    ...args: Parameters<typeof realUrlSafety.resolveHostAddresses>
  ) => (urlSafetyMocked ? [] : realUrlSafety.resolveHostAddresses(...args)),
  resolveRequestAddress: async (
    ...args: Parameters<typeof realUrlSafety.resolveRequestAddress>
  ) => (urlSafetyMocked ? {} : realUrlSafety.resolveRequestAddress(...args)),
  sanitizeUrlForOutput: (
    url: Parameters<typeof realUrlSafety.sanitizeUrlForOutput>[0],
  ) => (urlSafetyMocked ? url.href : realUrlSafety.sanitizeUrlForOutput(url)),
}));

mock.module("../credentials/metadata-store.js", () => ({
  getCredentialMetadata: (
    ...args: Parameters<typeof realMetadataStore.getCredentialMetadata>
  ) =>
    metadataMocked
      ? mockGetCredentialMetadata(...args)
      : realMetadataStore.getCredentialMetadata(...args),
  getCredentialMetadataById: (
    ...args: Parameters<typeof realMetadataStore.getCredentialMetadataById>
  ) =>
    metadataMocked
      ? undefined
      : realMetadataStore.getCredentialMetadataById(...args),
  upsertCredentialMetadata: (
    ...args: Parameters<typeof realMetadataStore.upsertCredentialMetadata>
  ) =>
    metadataMocked
      ? undefined
      : realMetadataStore.upsertCredentialMetadata(...args),
  deleteCredentialMetadata: (
    ...args: Parameters<typeof realMetadataStore.deleteCredentialMetadata>
  ) =>
    metadataMocked
      ? undefined
      : realMetadataStore.deleteCredentialMetadata(...args),
}));

// Import under test after all mock.module calls.
const { executeBrowserAttach } = await import("./browser-execution.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeContext(conversationId: string): ToolContext {
  return {
    conversationId,
    workingDir: "/tmp",
    trustClass: "guardian",
    signal: new AbortController().signal,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("acquireCdpClientWithMode: target_client_id overrides sticky backend mode", () => {
  beforeEach(() => {
    getCdpClientCalls.length = 0;
    getCdpClientMock.mockClear();
    setPreferredBackendKindMock.mockClear();
    clearPreferredBackendKindMock.mockClear();
    waitForExtensionClientMock.mockClear();
    stickyKind = null;
  });

  test("extension-pinned acquisition awaits the reconnect grace window", async () => {
    await executeBrowserAttach(
      { target_client_id: "host-client-grace" },
      makeContext("grace-window"),
    );

    // The grace wait runs before backend selection so a flapping extension
    // SSE reconnect doesn't hard-fail the dispatch, and it targets the exact
    // requested client.
    expect(waitForExtensionClientMock).toHaveBeenCalledTimes(1);
    expect(waitForExtensionClientMock).toHaveBeenCalledWith(
      undefined,
      "host-client-grace",
    );
    expect(getCdpClientCalls[0].mode).toBe("extension");
  });

  test("non-extension (sticky local, no target) does not wait on the extension", async () => {
    stickyKind = "local";

    await executeBrowserAttach({}, makeContext("no-grace-for-local"));

    expect(waitForExtensionClientMock).not.toHaveBeenCalled();
    expect(getCdpClientCalls[0].mode).toBe("local");
  });

  test("sticky local + target_client_id → getCdpClient receives mode:extension, not local", async () => {
    // Simulate a prior turn that pinned the conversation to the local backend.
    stickyKind = "local";

    await executeBrowserAttach(
      { target_client_id: "host-client-abc" },
      makeContext("sticky-local-override"),
    );

    expect(getCdpClientMock).toHaveBeenCalledTimes(1);
    // Fix 1: sticky "local" must be bypassed when target_client_id is present.
    expect(getCdpClientCalls[0].mode).toBe("extension");
    expect(getCdpClientCalls[0].targetClientId).toBe("host-client-abc");
  });

  test("sticky cdp-inspect + target_client_id → getCdpClient receives mode:extension, not cdp-inspect", async () => {
    stickyKind = "cdp-inspect";

    await executeBrowserAttach(
      { target_client_id: "host-client-xyz" },
      makeContext("sticky-inspect-override"),
    );

    expect(getCdpClientMock).toHaveBeenCalledTimes(1);
    expect(getCdpClientCalls[0].mode).toBe("extension");
    expect(getCdpClientCalls[0].targetClientId).toBe("host-client-xyz");
  });

  test("sticky local + no target_client_id → getCdpClient receives mode:local (sticky honored)", async () => {
    // Without target_client_id, the sticky preference must still apply.
    stickyKind = "local";

    await executeBrowserAttach(
      {}, // no target_client_id
      makeContext("sticky-honored"),
    );

    expect(getCdpClientMock).toHaveBeenCalledTimes(1);
    expect(getCdpClientCalls[0].mode).toBe("local");
    expect(getCdpClientCalls[0].targetClientId).toBeUndefined();
  });

  test("no sticky + target_client_id → getCdpClient receives mode:extension", async () => {
    stickyKind = null; // No prior sticky preference

    await executeBrowserAttach(
      { target_client_id: "host-client-fresh" },
      makeContext("no-sticky-targeted"),
    );

    expect(getCdpClientMock).toHaveBeenCalledTimes(1);
    expect(getCdpClientCalls[0].mode).toBe("extension");
    expect(getCdpClientCalls[0].targetClientId).toBe("host-client-fresh");
  });

  test("sticky host-bridge + no target_client_id → getCdpClient receives mode:host-bridge", async () => {
    // A prior turn succeeded on the desktop SSE bridge; the memo holds the
    // internal-only "host-bridge" kind and must round-trip through the
    // factory's pinned path.
    stickyKind = "host-bridge";

    await executeBrowserAttach({}, makeContext("sticky-bridge-honored"));

    expect(getCdpClientMock).toHaveBeenCalledTimes(1);
    expect(getCdpClientCalls[0].mode).toBe("host-bridge");
  });

  test("sticky host-bridge + target_client_id → getCdpClient receives mode:extension", async () => {
    stickyKind = "host-bridge";

    await executeBrowserAttach(
      { target_client_id: "host-client-bridge" },
      makeContext("sticky-bridge-override"),
    );

    expect(getCdpClientMock).toHaveBeenCalledTimes(1);
    expect(getCdpClientCalls[0].mode).toBe("extension");
    expect(getCdpClientCalls[0].targetClientId).toBe("host-client-bridge");
  });

  test("sticky host-bridge gone → memo cleared and auto retry runs", async () => {
    // The pinned host-bridge build throws (bridge disconnected or an
    // extension connected since the memo was written); the acquire layer
    // must clear the stale memo and retry with fresh auto selection.
    stickyKind = "host-bridge";
    getCdpClientMock.mockImplementationOnce(() => {
      getCdpClientCalls.push({ mode: "host-bridge" });
      throw new CdpError(
        "transport_error",
        'Pinned mode "host-bridge" unavailable: a Chrome Extension is now connected',
      );
    });

    await executeBrowserAttach({}, makeContext("sticky-bridge-fallback"));

    expect(getCdpClientMock).toHaveBeenCalledTimes(2);
    expect(getCdpClientCalls[0].mode).toBe("host-bridge");
    expect(getCdpClientCalls[1].mode).toBe("auto");
    expect(clearPreferredBackendKindMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// executeBrowserFillCredential — folded from the root orphan suite. The
// browser-manager mock above is shared; these tests flip it to
// per-conversation mode. url-safety and metadata-store are patched here,
// after the attach suite's tests, so they never shade the attach paths.
// ---------------------------------------------------------------------------

let sendCalls: {
  method: string;
  params: Record<string, unknown> | undefined;
}[] = [];
let sendHandler: (
  method: string,
  params: Record<string, unknown> | undefined,
) => unknown;
let detachCalls: number;

function resetCdpMock() {
  sendCalls = [];
  detachCalls = 0;
  sendHandler = defaultCdpHandler;
}

const fakeCdpSession = {
  send: async (method: string, params?: Record<string, unknown>) => {
    sendCalls.push({ method, params });
    const value = sendHandler(method, params);
    if (value instanceof Error) {
      throw value;
    }
    return value;
  },
  detach: async () => {
    detachCalls += 1;
  },
};

let mockPage: {
  close: () => Promise<void>;
  isClosed: () => boolean;
  context: () => {
    newCDPSession: (page: unknown) => Promise<typeof fakeCdpSession>;
  };
};

function resetMockPage() {
  mockPage = {
    close: async () => {},
    isClosed: () => false,
    context: () => ({
      newCDPSession: async (_page: unknown) => fakeCdpSession,
    }),
  };
}

function defaultCdpHandler(
  method: string,
  _params: Record<string, unknown> | undefined,
): unknown {
  switch (method) {
    case "Runtime.evaluate":
      return { result: { value: "https://example.com/" } };
    case "DOM.getDocument":
      return { root: { nodeId: 1 } };
    case "DOM.querySelector":
      return { nodeId: 42 };
    case "DOM.describeNode":
      return { node: { backendNodeId: 100 } };
    case "DOM.resolveNode":
      return { object: { objectId: "obj-1" } };
    case "Runtime.callFunctionOn":
      return { result: { value: undefined } };
    default:
      return {};
  }
}

const secureKeys = useMemorySecureKeyMap();
const getSpy = spyOn(secureKeysModule, "getSecureKeyAsync");

const { executeBrowserFillCredential } = await import("./browser-execution.js");

const ctx: ToolContext = {
  conversationId: "test-conversation",
  workingDir: "/tmp",
  trustClass: "guardian",
};

function defaultMetadata(service: string, field: string) {
  return {
    credentialId: `${service}:${field}`,
    service,
    field,
    allowedTools: ["browser_fill_credential"],
    allowedDomains: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

// ── browser_fill_credential ──────────────────────────────────────────

describe("executeBrowserFillCredential", () => {
  beforeEach(() => {
    factoryMocked = false;
    perConversationBackendKinds = true;
    preferredBackendKinds.clear();
    urlSafetyMocked = true;
    metadataMocked = true;
    resetMockPage();
    resetCdpMock();
    snapshotBackendNodeMaps.clear();
    secureKeys.clear();
    secureKeys.set(credentialKey("gmail", "password"), "super-secret-password");
    secureKeys.set(credentialKey("github", "token"), "super-secret-password");
    getSpy.mockClear();
    mockGetCredentialMetadata = mock((service: string, field: string) =>
      defaultMetadata(service, field),
    );
  });

  test("fills credential into element by element_id", async () => {
    snapshotBackendNodeMaps.set("test-conversation", new Map([["e1", 555]]));
    const result = await executeBrowserFillCredential(
      { service: "gmail", field: "password", element_id: "e1" },
      ctx,
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Filled password for gmail");

    // Backend path now goes through clearAndInsertText:
    //   Runtime.evaluate (getCurrentUrl)
    //   → DOM.focus
    //   → DOM.resolveNode
    //   → Runtime.callFunctionOn (clear)
    //   → DOM.focus (re-focus)
    //   → Input.insertText
    const methods = sendCalls.map((c) => c.method);
    expect(methods).toContain("DOM.focus");
    expect(methods).toContain("DOM.resolveNode");
    expect(methods).toContain("Runtime.callFunctionOn");
    expect(methods).toContain("Input.insertText");
    expect(methods).not.toContain("DOM.querySelector");

    const focusCall = sendCalls.find((c) => c.method === "DOM.focus")!;
    expect(focusCall.params).toEqual({ backendNodeId: 555 });

    const insertCall = sendCalls.find((c) => c.method === "Input.insertText")!;
    expect(insertCall.params).toEqual({ text: "super-secret-password" });

    expect(getSpy).toHaveBeenCalledWith(credentialKey("gmail", "password"));

    // CdpClient disposed in finally → session.detach called.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(detachCalls).toBe(1);
  });

  test("selects pre-populated content before inserting credential text", async () => {
    snapshotBackendNodeMaps.set("test-conversation", new Map([["e1", 555]]));
    await executeBrowserFillCredential(
      { service: "gmail", field: "password", element_id: "e1" },
      ctx,
    );

    // Selection must happen before Input.insertText so the credential replaces
    // existing content without mutating framework-owned editor state directly.
    const methodSeq = sendCalls.map((c) => c.method);
    const clearIdx = methodSeq.indexOf("Runtime.callFunctionOn");
    const insertIdx = methodSeq.indexOf("Input.insertText");
    expect(clearIdx).toBeGreaterThanOrEqual(0);
    expect(insertIdx).toBeGreaterThan(clearIdx);

    // Form fields and contenteditable targets use their native selection APIs.
    const clearCall = sendCalls[clearIdx]!;
    const fnDecl = z
      .looseObject({ functionDeclaration: z.string() })
      .parse(clearCall.params).functionDeclaration;
    expect(fnDecl).toContain("this.select()");
    expect(fnDecl).toContain("range.selectNodeContents(this)");
    expect(fnDecl).not.toContain('this.value = ""');
    expect(fnDecl).not.toContain("this.textContent =");

    const focusCount = methodSeq.filter((m) => m === "DOM.focus").length;
    expect(focusCount).toBe(1);
  });

  test("fills credential by CSS selector", async () => {
    const result = await executeBrowserFillCredential(
      { service: "github", field: "token", selector: 'input[name="password"]' },
      ctx,
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Filled token for github");

    // Selector path must resolve the backendNodeId via DOM.querySelector
    // before focusing + inserting text.
    const methods = sendCalls.map((c) => c.method);
    expect(methods).toContain("DOM.getDocument");
    expect(methods).toContain("DOM.querySelector");
    expect(methods).toContain("DOM.describeNode");
    expect(methods).toContain("DOM.focus");
    expect(methods).toContain("Input.insertText");

    // DOM.focus uses the backendNodeId (100) returned by DOM.describeNode
    const focusCall = sendCalls.find((c) => c.method === "DOM.focus")!;
    expect(focusCall.params).toEqual({ backendNodeId: 100 });

    const insertCall = sendCalls.find((c) => c.method === "Input.insertText")!;
    expect(insertCall.params).toEqual({ text: "super-secret-password" });
  });

  test("returns error when credential not found", async () => {
    mockGetCredentialMetadata = mock(() => undefined);
    snapshotBackendNodeMaps.set("test-conversation", new Map([["e1", 555]]));
    const result = await executeBrowserFillCredential(
      { service: "slack", field: "api_key", element_id: "e1" },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("No credential stored for slack/api_key");
    expect(result.content).toContain("assistant credentials prompt");
    // The broker short-circuits before DOM.focus is dispatched.
    const methods = sendCalls.map((c) => c.method);
    expect(methods).not.toContain("DOM.focus");
    expect(methods).not.toContain("Input.insertText");
  });

  test("returns error when metadata exists but no stored value", async () => {
    secureKeys.clear();
    snapshotBackendNodeMaps.set("test-conversation", new Map([["e1", 555]]));
    const result = await executeBrowserFillCredential(
      { service: "slack", field: "api_key", element_id: "e1" },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("No credential stored for slack/api_key");
    expect(result.content).toContain("assistant credentials prompt");
    const methods = sendCalls.map((c) => c.method);
    expect(methods).not.toContain("Input.insertText");
  });

  test("returns error when element not found", async () => {
    const result = await executeBrowserFillCredential(
      { service: "gmail", field: "password", element_id: "e99" },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('element_id "e99" not found');
    expect(result.content).toContain("snapshot");
    // Element resolution fails before any CDP session is opened.
    expect(sendCalls).toHaveLength(0);
    expect(detachCalls).toBe(0);
  });

  test("presses Enter after fill when press_enter is true", async () => {
    snapshotBackendNodeMaps.set("test-conversation", new Map([["e2", 222]]));
    const result = await executeBrowserFillCredential(
      {
        service: "gmail",
        field: "password",
        element_id: "e2",
        press_enter: true,
      },
      ctx,
    );
    expect(result.isError).toBe(false);
    const methods = sendCalls.map((c) => c.method);
    expect(methods).toContain("Input.insertText");
    // Enter dispatches rawKeyDown + char + keyUp.
    const keyEvents = sendCalls.filter(
      (c) => c.method === "Input.dispatchKeyEvent",
    );
    expect(keyEvents).toHaveLength(3);
    expect(
      z
        .looseObject({ type: z.string(), key: z.string() })
        .parse(keyEvents[0]!.params).type,
    ).toBe("rawKeyDown");
    expect(
      z
        .looseObject({ type: z.string(), key: z.string() })
        .parse(keyEvents[0]!.params).key,
    ).toBe("Enter");
    expect(
      z.looseObject({ type: z.string() }).parse(keyEvents[1]!.params).type,
    ).toBe("char");
    expect(
      z.looseObject({ type: z.string() }).parse(keyEvents[2]!.params).type,
    ).toBe("keyUp");
    // Enter must come AFTER Input.insertText.
    const insertIdx = sendCalls.findIndex(
      (c) => c.method === "Input.insertText",
    );
    const firstKeyIdx = sendCalls.findIndex(
      (c) => c.method === "Input.dispatchKeyEvent",
    );
    expect(firstKeyIdx).toBeGreaterThan(insertIdx);
  });

  test("credential value NEVER appears in result content", async () => {
    snapshotBackendNodeMaps.set("test-conversation", new Map([["e1", 555]]));
    const result = await executeBrowserFillCredential(
      { service: "gmail", field: "password", element_id: "e1" },
      ctx,
    );
    expect(result.isError).toBe(false);
    expect(result.content).not.toContain("super-secret-password");
  });

  test("returns error when service is missing", async () => {
    snapshotBackendNodeMaps.set("test-conversation", new Map([["e1", 555]]));
    const result = await executeBrowserFillCredential(
      { field: "password", element_id: "e1" },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("service is required");
  });

  test("returns error when field is missing", async () => {
    snapshotBackendNodeMaps.set("test-conversation", new Map([["e1", 555]]));
    const result = await executeBrowserFillCredential(
      { service: "gmail", element_id: "e1" },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("field is required");
  });

  // -----------------------------------------------------------------------
  // Broker-mediated credential access — verify broker path is used
  // -----------------------------------------------------------------------
  describe("broker integration", () => {
    test("fill succeeds with no domain or tool-policy checks", async () => {
      snapshotBackendNodeMaps.set("test-conversation", new Map([["e1", 555]]));
      const result = await executeBrowserFillCredential(
        { service: "gmail", field: "password", element_id: "e1" },
        ctx,
      );
      expect(result.isError).toBe(false);
      expect(result.content).toContain("Filled password for gmail");
      expect(result.content).not.toContain("super-secret-password");
    });

    test("credential access goes through broker (metadata + value checked)", async () => {
      snapshotBackendNodeMaps.set("test-conversation", new Map([["e1", 555]]));
      await executeBrowserFillCredential(
        { service: "gmail", field: "password", element_id: "e1" },
        ctx,
      );
      // Broker checks metadata first, then reads the value
      expect(mockGetCredentialMetadata).toHaveBeenCalledWith(
        "gmail",
        "password",
      );
      expect(getSpy).toHaveBeenCalledWith(credentialKey("gmail", "password"));
    });

    test("returns tool policy denial with actionable message", async () => {
      mockGetCredentialMetadata = mock((service: string, field: string) => ({
        ...defaultMetadata(service, field),
        allowedTools: ["some_other_tool"],
      }));
      snapshotBackendNodeMaps.set("test-conversation", new Map([["e1", 555]]));
      const result = await executeBrowserFillCredential(
        { service: "gmail", field: "password", element_id: "e1" },
        ctx,
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Policy denied");
      expect(result.content).toContain("not allowed to use credential");
      expect(result.content).toContain("assistant credentials prompt");
      // The broker short-circuits before Input.insertText fires.
      const methods = sendCalls.map((c) => c.method);
      expect(methods).not.toContain("Input.insertText");
    });

    test("returns domain policy denial with actionable message", async () => {
      mockGetCredentialMetadata = mock((service: string, field: string) => ({
        ...defaultMetadata(service, field),
        allowedDomains: ["other-site.com"],
      }));
      snapshotBackendNodeMaps.set("test-conversation", new Map([["e1", 555]]));
      const result = await executeBrowserFillCredential(
        { service: "gmail", field: "password", element_id: "e1" },
        ctx,
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Domain policy denied");
      expect(result.content).toContain("Navigate to an allowed domain");
      const methods = sendCalls.map((c) => c.method);
      expect(methods).not.toContain("Input.insertText");
    });

    test("passes current page domain to broker", async () => {
      mockGetCredentialMetadata = mock((service: string, field: string) => ({
        ...defaultMetadata(service, field),
        allowedDomains: ["example.com"],
      }));
      snapshotBackendNodeMaps.set("test-conversation", new Map([["e1", 555]]));
      const result = await executeBrowserFillCredential(
        { service: "gmail", field: "password", element_id: "e1" },
        ctx,
      );
      // Default handler returns https://example.com/ → matches allowedDomains
      expect(result.isError).toBe(false);
      expect(result.content).toContain("Filled password for gmail");
    });

    test("policy denial errors never contain credential values", async () => {
      mockGetCredentialMetadata = mock((service: string, field: string) => ({
        ...defaultMetadata(service, field),
        allowedTools: ["other_tool"],
      }));
      snapshotBackendNodeMaps.set("test-conversation", new Map([["e1", 555]]));
      const result = await executeBrowserFillCredential(
        { service: "gmail", field: "password", element_id: "e1" },
        ctx,
      );
      expect(result.isError).toBe(true);
      expect(result.content).not.toContain("super-secret-password");
    });
  });
});
