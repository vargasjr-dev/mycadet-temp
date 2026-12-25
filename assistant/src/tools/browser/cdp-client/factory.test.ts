import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { captureLogs } from "../../../__tests__/helpers/capture-logs.js";
import {
  clearHubClients,
  registerHubClient,
} from "../../../__tests__/helpers/hub-clients.js";
import { usePlaywrightLaunch } from "../../../__tests__/helpers/playwright.js";
import { setConfig } from "../../../__tests__/helpers/set-config.js";
import { mockHttp } from "../../../__tests__/requests-mock.js";
import { HostBrowserProxy } from "../../../daemon/host-browser-proxy.js";
import { assistantEventHub } from "../../../runtime/assistant-event-hub.js";
import type { ToolContext } from "../../types.js";
import { CdpError } from "./errors.js";

type Command = { method: string; params?: unknown };
let localSessions = 0,
  detached = 0,
  closed = 0;
const local: Command[] = [],
  inspect: Command[] = [];
const proxyRequests: Parameters<HostBrowserProxy["request"]>[] = [];
let proxyFailure: Error | undefined,
  protocolFailure: string | undefined,
  launchFailure: string | undefined,
  disconnect = false;
usePlaywrightLaunch(() => {
  localSessions++;
  if (launchFailure) {
    throw new Error(launchFailure);
  }
  return {
    on: () => {},
    detach: async () => {
      detached++;
    },
    send: async (method, params) => {
      local.push({ method, params });
      if (protocolFailure) {
        throw new Error(protocolFailure);
      }
      return { ok: true, via: "local" };
    },
  };
});
function connectProxy(via: string) {
  const proxy = HostBrowserProxy.instance;
  proxy.request = async (...args) => {
    proxyRequests.push(args);
    if (proxyFailure) {
      throw proxyFailure;
    }
    if (protocolFailure) {
      return {
        isError: true,
        content: JSON.stringify({ message: protocolFailure }),
      };
    }
    return { isError: false, content: JSON.stringify({ ok: true, via }) };
  };
  return proxy;
}
import { useDevTools } from "../../../__tests__/helpers/devtools.js";
beforeEach(() => {
  localSessions =
    detached =
    closed =
    local.length =
    inspect.length =
    proxyRequests.length =
      0;
  proxyFailure = protocolFailure = launchFailure = undefined;
  disconnect = false;
});
useDevTools(
  (method, params) => {
    inspect.push({ method, params });
    if (disconnect) {
      return undefined;
    }
    return protocolFailure
      ? { error: { code: -32000, message: protocolFailure } }
      : { result: { ok: true, via: "cdp-inspect" } };
  },
  () => {
    closed++;
  },
);
function probes() {
  return mockHttp()
    .calls()
    .filter((c) => c.url.includes("/json/version"));
}

/**
 * Config state driving the factory's config-based backend selection. Tests
 * flip `cdpInspectEnabled` and `desktopAutoConfig` via the setters below, which
 * seed the real workspace config so the factory's lazy `getConfig()` reads pick
 * the values up.
 */
let cdpInspectEnabled = false;
let desktopAutoConfig = { enabled: true, cooldownMs: 30_000 };

/** Seed `hostBrowser.cdpInspect` from the current mutable test state. */
function seedHostBrowserConfig(): void {
  setConfig("hostBrowser", {
    cdpInspect: {
      enabled: cdpInspectEnabled,
      host: "localhost",
      port: 9222,
      probeTimeoutMs: 500,
      desktopAuto: desktopAutoConfig,
    },
  });
}

function setCdpInspectEnabled(enabled: boolean): void {
  cdpInspectEnabled = enabled;
  seedHostBrowserConfig();
}

function setDesktopAutoConfig(config: {
  enabled: boolean;
  cooldownMs: number;
}): void {
  desktopAutoConfig = config;
  seedHostBrowserConfig();
}

/**
 * Captured log calls for verifying fallback log payloads.
 */
const logWarnCalls: Array<{ args: unknown[] }> = [];
const logDebugCalls: Array<{ args: unknown[] }> = [];

captureLogs((level, args) => {
  if (level === "warn") {
    logWarnCalls.push({ args });
  }
  if (level === "debug") {
    logDebugCalls.push({ args });
  }
});

afterEach(() => {
  clearHubClients(assistantEventHub);
  HostBrowserProxy.disposeInstance();
});
const {
  getCdpClient,
  buildCandidateList,
  buildChainedClient,
  buildPinnedCandidateList,
  _resetDesktopAutoCooldown,
  _getDesktopAutoCooldownSince,
  recordDesktopAutoCooldown,
  isDesktopAutoCooldownActive,
  _resetHostBridgeCooldown,
  _getHostBridgeCooldownSince,
  recordHostBridgeCooldown,
  isHostBridgeCooldownActive,
} = await import("./factory.js");

/**
 * Minimal ToolContext suitable for factory tests.
 */
function makeContext(
  overrides: Partial<ToolContext> & { conversationId: string },
): ToolContext {
  return { workingDir: "/tmp", trustClass: "guardian", ...overrides };
}

function browserClient(
  interfaceId: "chrome-extension" | "macos",
  actorPrincipalId?: string,
) {
  registerHubClient({
    hub: assistantEventHub,
    clientId: interfaceId + "-" + actorPrincipalId,
    interfaceId,
    capabilities: ["host_browser"],
    actorPrincipalId,
  });
}
function makeAvailableProxy(actor?: string) {
  clearHubClients(assistantEventHub);
  browserClient("chrome-extension", actor);
  return connectProxy("extension");
}
function makeMacosBridgeOnlyProxy(actor?: string) {
  clearHubClients(assistantEventHub);
  browserClient("macos", actor);
  return connectProxy("host-bridge");
}
function makeUnavailableProxy() {
  clearHubClients(assistantEventHub);
  return connectProxy("unavailable");
}
function makeActorScopedProxy(opts: {
  extensionActors: string[];
  bridgeActors: string[];
}) {
  clearHubClients(assistantEventHub);
  for (const actor of opts.extensionActors) {
    browserClient("chrome-extension", actor);
  }
  for (const actor of opts.bridgeActors) {
    browserClient("macos", actor);
  }
  return connectProxy("extension");
}
describe("getCdpClient", () => {
  beforeEach(() => {
    setCdpInspectEnabled(false);
    setDesktopAutoConfig({ enabled: true, cooldownMs: 30_000 });
    _resetDesktopAutoCooldown();
    _resetHostBridgeCooldown();
    logWarnCalls.length = 0;
    logDebugCalls.length = 0;
  });

  // ── Candidate selection (kind reported before first send) ────────────

  test("routes to ExtensionCdpClient when hostBrowserProxy is set and available", async () => {
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "test-convo",
    });

    const client = getCdpClient(ctx);

    // kind should reflect extension before first send (top candidate)
    expect(client.kind).toBe("extension");
    expect(client.conversationId).toBe("test-convo");

    // Lazy creation: client is not created until first send
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(
        await client.send("Page.navigate", { url: "https://example.com" }),
      );
    expect(result).toEqual({ ok: true, via: "extension" });
    expect(proxyRequests.length).toBe(1);
    // Call signature includes optional cdpSessionId, sourceActorPrincipalId,
    // and targetClientId (all undefined here — no pinned session id, no actor
    // binding, no explicit client target in this legacy ctx).
    expect(proxyRequests[0].slice(1)).toEqual([
      "test-convo",
      undefined,
      undefined,
      undefined,
    ]);
    expect(localSessions).toBe(0);
    expect(probes().length).toBe(0);
  });

  test("skips extension when hostBrowserProxy is present but unavailable", async () => {
    makeUnavailableProxy();

    const ctx = makeContext({
      conversationId: "disconnected-proxy",
    });

    const client = getCdpClient(ctx);

    // Should fall through to local since extension is not available
    expect(client.kind).toBe("local");
    expect(client.conversationId).toBe("disconnected-proxy");

    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Page.navigate"));
    expect(result).toEqual({ ok: true, via: "local" });
    expect(proxyRequests.length).toBe(0);
    expect(localSessions).toBe(1);
  });

  test("skips extension but uses cdp-inspect when proxy unavailable and cdp-inspect enabled", async () => {
    setCdpInspectEnabled(true);
    makeUnavailableProxy();

    const ctx = makeContext({
      conversationId: "disconnected-inspect",
    });

    const client = getCdpClient(ctx);

    expect(client.kind).toBe("cdp-inspect");

    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Page.navigate"));
    expect(result).toEqual({ ok: true, via: "cdp-inspect" });
    expect(proxyRequests.length).toBe(0);
    expect(probes().length).toBe(1);
  });

  test("extension wins even when cdpInspect is enabled", async () => {
    setCdpInspectEnabled(true);
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "ext-wins",
    });

    const client = getCdpClient(ctx);

    expect(client.kind).toBe("extension");
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Page.navigate"));
    expect(result).toEqual({ ok: true, via: "extension" });
    expect(proxyRequests.length).toBe(1);
    expect(probes().length).toBe(0);
    expect(localSessions).toBe(0);
  });

  test("routes to CdpInspectClient when cdpInspect is enabled and extension is absent", async () => {
    setCdpInspectEnabled(true);
    const ctx = makeContext({
      conversationId: "inspect-convo",
    });

    const client = getCdpClient(ctx);

    expect(client.kind).toBe("cdp-inspect");
    expect(client.conversationId).toBe("inspect-convo");

    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(
        await client.send("Page.navigate", { url: "https://example.com" }),
      );
    expect(result).toEqual({ ok: true, via: "cdp-inspect" });
    expect(probes().length).toBe(1);
    expect(probes()[0].url).toBe("http://localhost:9222/json/version");
    expect(proxyRequests.length).toBe(0);
    expect(localSessions).toBe(0);
  });

  test("routes to LocalCdpClient when cdpInspect is disabled and extension is absent", async () => {
    setCdpInspectEnabled(false);
    const ctx = makeContext({
      conversationId: "local-convo",
    });

    const client = getCdpClient(ctx);

    expect(client.kind).toBe("local");
    expect(client.conversationId).toBe("local-convo");

    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Runtime.evaluate", { expression: "1+1" }));
    expect(result).toEqual({ ok: true, via: "local" });
    expect(localSessions).toBe(1);
    expect(client.conversationId).toBe("local-convo");
    expect(proxyRequests.length).toBe(0);
    expect(probes().length).toBe(0);
  });

  test("routes to LocalCdpClient when hostBrowserProxy key is omitted", async () => {
    const ctx = makeContext({ conversationId: "another-convo" });

    const client = getCdpClient(ctx);

    expect(client.kind).toBe("local");
    expect(client.conversationId).toBe("another-convo");

    await client.send("Runtime.evaluate");
    expect(localSessions).toBe(1);
    expect(client.conversationId).toBe("another-convo");
    expect(proxyRequests.length).toBe(0);
    expect(probes().length).toBe(0);
  });

  // ── Backwards compatibility: omitted mode behaves as auto ───────────

  test("getCdpClient without options behaves identically to auto mode", async () => {
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "no-opts",
    });

    const client = getCdpClient(ctx);
    expect(client.kind).toBe("extension");
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Page.navigate"));
    expect(result).toEqual({ ok: true, via: "extension" });
  });

  test("getCdpClient with explicit auto mode behaves identically to omitted mode", async () => {
    const ctx = makeContext({ conversationId: "explicit-auto" });

    const client = getCdpClient(ctx, { mode: "auto" });
    expect(client.kind).toBe("local");
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Runtime.evaluate"));
    expect(result).toEqual({ ok: true, via: "local" });
  });

  // ── send() forwarding ────────────────────────────────────────────────

  test("forwards send() through the manager to the extension-backed client", async () => {
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "send-ext",
    });

    const client = getCdpClient(ctx);
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(
        await client.send("Page.navigate", { url: "https://example.com" }),
      );

    expect(result).toEqual({ ok: true, via: "extension" });
    expect(proxyRequests).toHaveLength(1);
    expect(proxyRequests[0][0]).toMatchObject({
      cdpMethod: "Page.navigate",
      cdpParams: { url: "https://example.com" },
    });
    expect(local).toHaveLength(0);
    expect(inspect).toHaveLength(0);
  });

  test("forwards send() through the manager to the local-backed client", async () => {
    const ctx = makeContext({ conversationId: "send-local" });

    const client = getCdpClient(ctx);
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Runtime.evaluate", { expression: "1+1" }));

    expect(result).toEqual({ ok: true, via: "local" });
    expect(local).toHaveLength(1);
    expect(local[0]).toMatchObject({
      method: "Runtime.evaluate",
      params: { expression: "1+1" },
    });
    expect(proxyRequests).toHaveLength(0);
    expect(inspect).toHaveLength(0);
  });

  test("forwards send() through the manager to the cdp-inspect-backed client", async () => {
    setCdpInspectEnabled(true);
    const ctx = makeContext({ conversationId: "send-inspect" });

    const client = getCdpClient(ctx);
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(
        await client.send("Page.navigate", { url: "https://example.com" }),
      );

    expect(result).toEqual({ ok: true, via: "cdp-inspect" });
    expect(inspect).toHaveLength(1);
    expect(inspect[0]).toMatchObject({
      method: "Page.navigate",
      params: { url: "https://example.com" },
    });
    expect(proxyRequests).toHaveLength(0);
    expect(local).toHaveLength(0);
  });

  // ── Error propagation ────────────────────────────────────────────────

  test("propagates CdpError (cdp_error) thrown by the underlying client without failover", async () => {
    setCdpInspectEnabled(true);
    const ctx = makeContext({ conversationId: "err-no-failover" });
    const client = getCdpClient(ctx);

    // Override cdp-inspect client to throw a cdp_error
    protocolFailure = "kaboom";

    await expect(
      client.send("Page.navigate", { url: "https://example.com" }),
    ).rejects.toMatchObject({ code: "cdp_error", message: "kaboom" });

    // Should NOT have fallen through to local
    expect(localSessions).toBe(0);
  });

  test("propagates caller AbortSignal to the underlying client", async () => {
    const ctx = makeContext({ conversationId: "abort-local" });
    const client = getCdpClient(ctx);
    const controller = new AbortController();

    // First, do a normal send to establish the sticky backend
    await client.send("Runtime.evaluate", { expression: "1" });

    controller.abort();
    await expect(
      client.send("Page.navigate", { url: "https://x" }, controller.signal),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(local).toHaveLength(1);
  });

  // ── Dispose ──────────────────────────────────────────────────────────

  test("dispose() tears down the underlying client and rejects further sends", async () => {
    const ctx = makeContext({ conversationId: "dispose-local" });
    const client = getCdpClient(ctx);

    // Trigger client creation via send
    await client.send("Runtime.evaluate");
    expect(local.length).toBeGreaterThan(0);

    client.dispose();
    await Promise.resolve();
    expect(detached).toBe(1);

    // A second dispose is a no-op.
    client.dispose();
    await Promise.resolve();
    expect(detached).toBe(1);

    await expect(client.send("Runtime.evaluate")).rejects.toMatchObject({
      code: "disposed",
    });
  });

  test("dispose() on an extension-backed client tears down the extension client", async () => {
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "dispose-ext",
    });

    const client = getCdpClient(ctx);
    await client.send("Page.navigate");
    client.dispose();

    await expect(client.send("Page.navigate")).rejects.toMatchObject({
      code: "disposed",
    });
  });

  test("dispose() on a cdp-inspect-backed client tears down the inspect client", async () => {
    setCdpInspectEnabled(true);
    const ctx = makeContext({ conversationId: "dispose-inspect" });

    const client = getCdpClient(ctx);
    await client.send("Page.navigate");
    client.dispose();

    expect(closed).toBe(1);
  });

  test("send() after dispose() on a cdp-inspect-backed client rejects with disposed", async () => {
    setCdpInspectEnabled(true);
    const ctx = makeContext({ conversationId: "post-dispose-inspect" });

    const client = getCdpClient(ctx);
    await client.send("Page.navigate");
    client.dispose();

    // Double dispose is a no-op.
    client.dispose();
    expect(closed).toBe(1);

    await expect(client.send("Page.navigate")).rejects.toMatchObject({
      code: "disposed",
    });
  });

  test("dispose() before first send still rejects further sends", async () => {
    const ctx = makeContext({ conversationId: "dispose-before-send" });
    const client = getCdpClient(ctx);

    client.dispose();

    await expect(client.send("Runtime.evaluate")).rejects.toMatchObject({
      code: "disposed",
    });
    // No clients should have been created
    expect(localSessions).toBe(0);
  });

  // ── transportInterface backwards compatibility ──────────────────────

  test("context without transportInterface still routes to local backend", async () => {
    const ctx = makeContext({ conversationId: "no-interface" });
    expect(ctx.transportInterface).toBeUndefined();

    const client = getCdpClient(ctx);

    expect(client.kind).toBe("local");
    expect(client.conversationId).toBe("no-interface");
    await client.send("Runtime.evaluate");
    expect(localSessions).toBe(1);
  });

  test("context with transportInterface set routes normally to extension backend", async () => {
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "macos-ext",
      transportInterface: "macos",
    });

    const client = getCdpClient(ctx);

    expect(client.kind).toBe("extension");
    expect(client.conversationId).toBe("macos-ext");
    await client.send("Page.navigate");
    expect(proxyRequests.length).toBe(1);
  });

  test("context with transportInterface=macos routes to desktop-auto cdp-inspect when no proxy", async () => {
    const ctx = makeContext({
      conversationId: "macos-local",
      transportInterface: "macos",
    });

    const client = getCdpClient(ctx);

    // desktopAuto.enabled is true by default and no proxy is provisioned,
    // so cdp-inspect is the first candidate (desktop-auto path).
    expect(client.kind).toBe("cdp-inspect");
    expect(client.conversationId).toBe("macos-local");
    await client.send("Page.navigate");
    expect(probes().length).toBe(1);
  });

  test("context with transportInterface set routes to cdp-inspect when enabled", async () => {
    setCdpInspectEnabled(true);
    const ctx = makeContext({
      conversationId: "macos-inspect",
      transportInterface: "macos",
    });

    const client = getCdpClient(ctx);

    expect(client.kind).toBe("cdp-inspect");
    expect(client.conversationId).toBe("macos-inspect");
    await client.send("Page.navigate");
    expect(probes().length).toBe(1);
  });

  test("threads sourceActorPrincipalId from ToolContext into createExtensionCdpClient", async () => {
    // The proxy uses sourceActorPrincipalId to refuse cross-user dispatch
    // when host_browser is exposed cross-client (web/iOS turn → connected
    // extension/macOS bridge). The factory must thread the value from the
    // ToolContext through to ExtensionCdpClient on every candidate-list path
    // so the actor identity reaches the proxy at request time.
    makeAvailableProxy("user-actor-1");

    const ctx = makeContext({
      conversationId: "actor-bound",
      sourceActorPrincipalId: "user-actor-1",
    });

    const client = getCdpClient(ctx);
    await client.send("Page.navigate");

    expect(proxyRequests.length).toBe(1);
    expect(proxyRequests[0].slice(1)).toEqual([
      "actor-bound",
      undefined,
      "user-actor-1",
      undefined,
    ]);
  });

  test("threads targetClientId from options into createExtensionCdpClient", async () => {
    makeAvailableProxy("user-actor-1");

    const ctx = makeContext({
      conversationId: "targeted-client",
      sourceActorPrincipalId: "user-actor-1",
    });

    const client = getCdpClient(ctx, { targetClientId: "specific-ext-client" });
    await client.send("Page.navigate");

    expect(proxyRequests.length).toBe(1);
    expect(proxyRequests[0].slice(1)).toEqual([
      "targeted-client",
      undefined,
      "user-actor-1",
      "specific-ext-client",
    ]);
  });

  // ── auto mode + targetClientId: no fallback (Fix 2) ─────────────────

  test("auto mode + targetClientId + no extension → throws targeting error, does not fall through to local", () => {
    // No extension connected — without targetClientId, local would be the
    // fallback. With targetClientId, the factory must fail immediately.
    const ctx = makeContext({ conversationId: "auto-targeted-no-ext" });

    expect(() =>
      getCdpClient(ctx, {
        mode: "auto",
        targetClientId: "specific-host-client",
      }),
    ).toThrow(
      expect.objectContaining({
        code: "transport_error",
        message: expect.stringContaining("specific-host-client"),
      }),
    );
    expect(localSessions).toBe(0);
    expect(probes().length).toBe(0);
  });

  test("auto mode + targetClientId + extension available → routes only to extension, no other backends tried", async () => {
    setCdpInspectEnabled(true); // cdp-inspect would normally be in the candidate list
    makeAvailableProxy("actor-42");

    const ctx = makeContext({
      conversationId: "auto-targeted-ext-available",
      sourceActorPrincipalId: "actor-42",
    });

    const client = getCdpClient(ctx, {
      mode: "auto",
      targetClientId: "specific-host-client",
    });
    expect(client.kind).toBe("extension");

    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Page.navigate"));
    expect(result).toEqual({ ok: true, via: "extension" });

    expect(proxyRequests.length).toBe(1);
    expect(proxyRequests[0].slice(1)).toEqual([
      "auto-targeted-ext-available",
      undefined,
      "actor-42",
      "specific-host-client",
    ]);
    // cdp-inspect and local must NOT have been tried — no fallback.
    expect(probes().length).toBe(0);
    expect(localSessions).toBe(0);
  });
});

// ── buildCandidateList tests ─────────────────────────────────────────────

describe("buildCandidateList", () => {
  beforeEach(() => {
    setCdpInspectEnabled(false);
    setDesktopAutoConfig({ enabled: true, cooldownMs: 30_000 });
    _resetDesktopAutoCooldown();
    _resetHostBridgeCooldown();
  });

  test("includes extension candidate when proxy is present and available", () => {
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "candidates-ext",
    });

    const candidates = buildCandidateList(ctx);

    expect(candidates.length).toBeGreaterThanOrEqual(2);
    expect(candidates[0].kind).toBe("extension");
    // Local is always present as fallback
    expect(candidates[candidates.length - 1].kind).toBe("local");
  });

  test("excludes extension candidate when proxy is present but unavailable", () => {
    makeUnavailableProxy();

    const ctx = makeContext({
      conversationId: "candidates-no-ext",
    });

    const candidates = buildCandidateList(ctx);

    expect(candidates.every((c) => c.kind !== "extension")).toBe(true);
    expect(candidates[0].kind).toBe("local");
  });

  test("uses host-bridge candidate when only macOS SSE bridge is connected", () => {
    // isAvailable() = true but hasExtensionClient() = false: only macOS bridge.
    // The bridge gets its own first-class candidate kind — it must NOT be
    // labelled "extension" (it routes raw CDP through localhost:9222 on the
    // host and cannot serve Cadet.* pseudo-methods).
    makeMacosBridgeOnlyProxy();

    const ctx = makeContext({
      conversationId: "candidates-macos-bridge-only",
    });

    const candidates = buildCandidateList(ctx);

    expect(candidates.every((c) => c.kind !== "extension")).toBe(true);
    expect(candidates[0].kind).toBe("host-bridge");
    expect(candidates[candidates.length - 1].kind).toBe("local");
  });

  test("host-bridge candidate is absent when an extension is connected", () => {
    makeAvailableProxy();
    const ctx = makeContext({ conversationId: "candidates-ext-no-bridge" });

    const candidates = buildCandidateList(ctx);

    expect(candidates[0].kind).toBe("extension");
    expect(candidates.every((c) => c.kind !== "host-bridge")).toBe(true);
  });

  test("host-bridge candidate is absent when the proxy is unavailable", () => {
    makeUnavailableProxy();
    const ctx = makeContext({ conversationId: "candidates-no-bridge" });

    const candidates = buildCandidateList(ctx);

    expect(candidates.every((c) => c.kind !== "host-bridge")).toBe(true);
    expect(candidates[0].kind).toBe("local");
  });

  test("host-bridge candidate is skipped while the bridge cooldown is active", () => {
    makeMacosBridgeOnlyProxy();
    const ctx = makeContext({ conversationId: "candidates-bridge-cooldown" });

    recordHostBridgeCooldown();
    const candidates = buildCandidateList(ctx);

    expect(candidates.every((c) => c.kind !== "host-bridge")).toBe(true);

    _resetHostBridgeCooldown();
    const after = buildCandidateList(ctx);
    expect(after[0].kind).toBe("host-bridge");
  });

  test("host-bridge cooldown is independent of the desktop-auto cooldown", () => {
    makeMacosBridgeOnlyProxy();
    const ctx = makeContext({
      conversationId: "candidates-bridge-cooldown-independent",
      transportInterface: "macos",
    });

    recordDesktopAutoCooldown();
    const candidates = buildCandidateList(ctx);

    // Desktop-auto cooldown suppresses cdp-inspect but not the bridge.
    expect(candidates[0].kind).toBe("host-bridge");
    expect(candidates.every((c) => c.kind !== "cdp-inspect")).toBe(true);
    expect(isHostBridgeCooldownActive(30_000)).toBe(false);
  });

  test("host-bridge cooldown is scoped per actor", () => {
    // One actor's missing debug port must not suppress another actor's
    // only route to their own Chrome on a multi-actor cloud daemon.
    makeActorScopedProxy({
      extensionActors: [],
      bridgeActors: ["actor-a", "actor-b"],
    });

    recordHostBridgeCooldown("actor-a");

    const forA = buildCandidateList(
      makeContext({
        conversationId: "cooldown-actor-a",
        sourceActorPrincipalId: "actor-a",
      }),
    );
    expect(forA.every((c) => c.kind !== "host-bridge")).toBe(true);

    const forB = buildCandidateList(
      makeContext({
        conversationId: "cooldown-actor-b",
        sourceActorPrincipalId: "actor-b",
      }),
    );
    expect(forB[0].kind).toBe("host-bridge");

    // Actor-scoped cooldowns do not leak into the no-actor default slot.
    expect(isHostBridgeCooldownActive(30_000)).toBe(false);
    expect(isHostBridgeCooldownActive(30_000, "actor-a")).toBe(true);
    expect(isHostBridgeCooldownActive(30_000, "actor-b")).toBe(false);
  });

  test("ordering on a macOS turn with bridge only: host-bridge > cdp-inspect > local", () => {
    makeMacosBridgeOnlyProxy();
    const ctx = makeContext({
      conversationId: "candidates-bridge-order",
      transportInterface: "macos",
    });

    const candidates = buildCandidateList(ctx);

    expect(candidates.map((c) => c.kind)).toEqual([
      "host-bridge",
      "cdp-inspect",
      "local",
    ]);
  });

  test("host-bridge create() threads proxy + actor and never reads pinned tabs", async () => {
    makeMacosBridgeOnlyProxy("actor-1");

    const ctx = makeContext({
      conversationId: "candidates-bridge-create",
      sourceActorPrincipalId: "actor-1",
    });

    const candidates = buildCandidateList(ctx);
    expect(candidates[0].kind).toBe("host-bridge");
    const client = buildChainedClient(ctx.conversationId, candidates);
    await client.send("Page.navigate");
    client.dispose();

    expect(proxyRequests[0].slice(1, 4)).toEqual([
      "candidates-bridge-create",
      undefined,
      "actor-1",
    ]);
  });

  test("multi-actor: another actor's extension does not select the extension candidate", () => {
    // Actor A has an extension; actor B has only the bridge. B's
    // conversation must get the host-bridge candidate, not an
    // extension-labelled client that the proxy would route to B's bridge.
    makeActorScopedProxy({
      extensionActors: ["actor-a"],
      bridgeActors: ["actor-b"],
    });
    const ctx = makeContext({
      conversationId: "candidates-multi-actor-b",
      sourceActorPrincipalId: "actor-b",
    });

    const candidates = buildCandidateList(ctx);

    expect(candidates[0].kind).toBe("host-bridge");
    expect(candidates.every((c) => c.kind !== "extension")).toBe(true);
  });

  test("multi-actor: the extension owner still gets the extension candidate", () => {
    makeActorScopedProxy({
      extensionActors: ["actor-a"],
      bridgeActors: ["actor-b"],
    });
    const ctx = makeContext({
      conversationId: "candidates-multi-actor-a",
      sourceActorPrincipalId: "actor-a",
    });

    const candidates = buildCandidateList(ctx);

    expect(candidates[0].kind).toBe("extension");
    expect(candidates.every((c) => c.kind !== "host-bridge")).toBe(true);
  });

  test("multi-actor: actor with no clients at all gets neither proxy candidate", () => {
    makeActorScopedProxy({
      extensionActors: ["actor-a"],
      bridgeActors: ["actor-b"],
    });
    const ctx = makeContext({
      conversationId: "candidates-multi-actor-c",
      sourceActorPrincipalId: "actor-c",
    });

    const candidates = buildCandidateList(ctx);

    expect(
      candidates.every(
        (c) => c.kind !== "extension" && c.kind !== "host-bridge",
      ),
    ).toBe(true);
    expect(candidates[candidates.length - 1].kind).toBe("local");
  });

  test("includes cdp-inspect candidate when enabled in config", () => {
    setCdpInspectEnabled(true);
    const ctx = makeContext({ conversationId: "candidates-inspect" });

    const candidates = buildCandidateList(ctx);

    expect(candidates[0].kind).toBe("cdp-inspect");
    expect(candidates[1].kind).toBe("local");
  });

  test("candidate order: extension > cdp-inspect > local when all present", () => {
    setCdpInspectEnabled(true);
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "candidates-all",
    });

    const candidates = buildCandidateList(ctx);

    expect(candidates.length).toBe(3);
    expect(candidates[0].kind).toBe("extension");
    expect(candidates[1].kind).toBe("cdp-inspect");
    expect(candidates[2].kind).toBe("local");
  });

  test("local is always included as final candidate", () => {
    const ctx = makeContext({ conversationId: "candidates-local-only" });

    const candidates = buildCandidateList(ctx);

    expect(candidates.length).toBe(1);
    expect(candidates[0].kind).toBe("local");
  });

  // ── targetClientId: no-fallback single-extension list (Fix 2) ────────

  test("targetClientId: returns a single extension candidate when extension is available", () => {
    makeAvailableProxy();

    const ctx = makeContext({ conversationId: "target-with-ext" });

    const candidates = buildCandidateList(ctx, "host-client-42");

    // Must be exactly one candidate — no cdp-inspect or local fallbacks.
    expect(candidates.length).toBe(1);
    expect(candidates[0].kind).toBe("extension");
    expect(candidates[0].reason).toContain("host-client-42");
  });

  test("targetClientId: throws transport_error immediately when no Chrome Extension is connected", () => {
    // No extension — local would normally be the fallback, but targeting
    // requires the proxy path and must fail loudly instead of routing elsewhere.
    const ctx = makeContext({ conversationId: "target-no-ext" });

    expect(() => buildCandidateList(ctx, "host-client-42")).toThrow(
      expect.objectContaining({
        code: "transport_error",
        message: expect.stringContaining("host-client-42"),
      }),
    );
    // Verify we did NOT silently fall through to a local candidate.
    expect(localSessions).toBe(0);
  });

  test("targetClientId: threads targetClientId into the extension candidate's create() call", async () => {
    makeAvailableProxy("actor-1");

    const ctx = makeContext({
      conversationId: "target-threads-id",
      sourceActorPrincipalId: "actor-1",
    });

    const candidates = buildCandidateList(ctx, "host-client-99");
    expect(candidates.length).toBe(1);

    const client = buildChainedClient(ctx.conversationId, candidates);
    await client.send("Page.navigate");
    client.dispose();

    expect(proxyRequests.length).toBe(1);
    expect(proxyRequests[0].slice(1)).toEqual([
      "target-threads-id",
      undefined,
      "actor-1",
      "host-client-99",
    ]);
  });
});

// ── buildChainedClient failover tests ────────────────────────────────────

describe("buildChainedClient failover", () => {
  beforeEach(() => {
    setCdpInspectEnabled(false);
    setDesktopAutoConfig({ enabled: true, cooldownMs: 30_000 });
    _resetDesktopAutoCooldown();
    _resetHostBridgeCooldown();
    logWarnCalls.length = 0;
    logDebugCalls.length = 0;
  });

  test("fails over from extension to local on transport_error", async () => {
    makeAvailableProxy();

    // Make extension client fail with transport_error
    proxyFailure = new Error("Extension WebSocket disconnected");

    const ctx = makeContext({
      conversationId: "failover-ext-to-local",
    });

    const client = getCdpClient(ctx);
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(
        await client.send("Page.navigate", { url: "https://example.com" }),
      );

    expect(result).toEqual({ ok: true, via: "local" });
    // Extension was tried first
    expect(proxyRequests.length).toBe(1);
    // Then local was used as fallback
    expect(localSessions).toBe(1);
  });

  test("fails over from extension to cdp-inspect to local on transport errors", async () => {
    setCdpInspectEnabled(true);
    makeAvailableProxy();

    // Make extension fail with transport_error
    proxyFailure = new Error("Extension disconnected");

    // Make cdp-inspect also fail with transport_error
    disconnect = true;

    const ctx = makeContext({
      conversationId: "failover-chain",
    });

    const client = getCdpClient(ctx);
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(
        await client.send("Page.navigate", { url: "https://example.com" }),
      );

    expect(result).toEqual({ ok: true, via: "local" });
    expect(proxyRequests.length).toBe(1);
    expect(probes().length).toBe(1);
    expect(localSessions).toBe(1);
  });

  test("fails over from host-bridge to local and records the bridge cooldown", async () => {
    makeMacosBridgeOnlyProxy();

    // Bridge fails like Chrome without a debug port: structured
    // "unreachable" envelope → transport_error.
    proxyFailure = new Error("HTTP 404 from http://localhost:9222/json/list");

    const ctx = makeContext({ conversationId: "failover-bridge-to-local" });

    const client = getCdpClient(ctx);
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(
        await client.send("Page.navigate", { url: "https://example.com" }),
      );

    expect(result).toEqual({ ok: true, via: "local" });
    expect(proxyRequests.length).toBe(1);
    expect(localSessions).toBe(1);
    // Cooldown was recorded so the next candidate list skips the bridge.
    expect(_getHostBridgeCooldownSince()).toBeGreaterThan(0);
    expect(_getDesktopAutoCooldownSince()).toBe(0);
    const after = buildCandidateList(ctx);
    expect(after.every((c) => c.kind !== "host-bridge")).toBe(true);
  });

  test("host-bridge failover records the cooldown under the failing actor only", async () => {
    makeActorScopedProxy({
      extensionActors: [],
      bridgeActors: ["actor-a", "actor-b"],
    });
    proxyFailure = new Error("HTTP 404 from http://localhost:9222/json/list");

    const client = getCdpClient(
      makeContext({
        conversationId: "cooldown-record-actor-a",
        sourceActorPrincipalId: "actor-a",
      }),
    );
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(
        await client.send("Page.navigate", { url: "https://example.com" }),
      );

    expect(result).toEqual({ ok: true, via: "local" });
    expect(_getHostBridgeCooldownSince("actor-a")).toBeGreaterThan(0);
    expect(_getHostBridgeCooldownSince("actor-b")).toBe(0);
    expect(_getHostBridgeCooldownSince()).toBe(0);
  });

  test("sticky host-bridge client rejects tab operations with a clear error", async () => {
    makeMacosBridgeOnlyProxy();
    const ctx = makeContext({ conversationId: "bridge-tab-ops" });

    const client = getCdpClient(ctx);
    await client.send("Page.navigate", { url: "https://example.com" });
    expect(client.kind).toBe("host-bridge");

    // The bridge client has no listTabs/selectTab/closeTab, so the
    // chained client surfaces the not-supported transport_error.
    await expect(client.listTabs()).rejects.toThrow(
      "extension backend required",
    );
  });

  test("does NOT fail over on cdp_error -- propagates immediately", async () => {
    setCdpInspectEnabled(true);
    makeAvailableProxy();

    // Make extension fail with cdp_error (not transport_error)
    protocolFailure = "Protocol error";

    const ctx = makeContext({
      conversationId: "no-failover-cdp-error",
    });

    const client = getCdpClient(ctx);

    await expect(
      client.send("Page.navigate", { url: "https://example.com" }),
    ).rejects.toMatchObject({
      code: "cdp_error",
      message: "Protocol error",
    });

    // cdp-inspect and local should NOT have been tried
    expect(probes().length).toBe(0);
    expect(localSessions).toBe(0);
  });

  test("transport_error on last candidate propagates the error", async () => {
    // Only local is available (no extension, no cdp-inspect)
    const ctx = makeContext({ conversationId: "last-candidate-fail" });

    // Make local fail with transport_error
    launchFailure = "Playwright failed to launch";

    const client = getCdpClient(ctx);

    await expect(client.send("Page.navigate")).rejects.toMatchObject({
      code: "transport_error",
      message: "Playwright failed to launch",
    });
  });

  // ── Sticky backend tests ─────────────────────────────────────────────

  test("backend becomes sticky after first successful command", async () => {
    setCdpInspectEnabled(true);
    makeAvailableProxy();

    // Make extension fail on first call with transport_error
    proxyFailure = new Error("Extension disconnected");

    const ctx = makeContext({
      conversationId: "sticky-test",
    });

    const client = getCdpClient(ctx);

    // First send fails over from extension to cdp-inspect
    const result1 = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(
        await client.send("Page.navigate", { url: "https://example.com" }),
      );
    expect(result1).toEqual({ ok: true, via: "cdp-inspect" });

    // Second send should reuse cdp-inspect without trying extension again
    const result2 = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Runtime.evaluate", { expression: "1+1" }));
    expect(result2).toEqual({ ok: true, via: "cdp-inspect" });

    // Extension should only have been constructed once (during failover)
    expect(proxyRequests.length).toBe(1);
    // cdp-inspect should only have been constructed once (sticky)
    expect(probes().length).toBe(1);
    // Local should never have been constructed
    expect(localSessions).toBe(0);

    // Verify the sticky client's send was called for both commands
    // The first call is from failover, the second from sticky path
    expect(inspect).toHaveLength(2);
  });

  test("a sticky local session surfaces subsequent protocol errors", async () => {
    const ctx = makeContext({ conversationId: "sticky-err" });

    const client = getCdpClient(ctx);

    // First send succeeds, establishing local as sticky
    await client.send("Runtime.evaluate", { expression: "1" });
    expect(client.kind).toBe("local");

    protocolFailure = "Connection lost";
    await expect(client.send("Page.navigate")).rejects.toMatchObject({
      code: "cdp_error",
    });
    expect(localSessions).toBe(1);
  });
  // ── Edge cases ───────────────────────────────────────────────────────

  test("buildChainedClient throws on empty candidate list", () => {
    expect(() => buildChainedClient("test", [])).toThrow(
      "CDP factory: no backend candidates available",
    );
  });

  test("kind reflects the active backend after failover", async () => {
    makeAvailableProxy();

    // Make extension fail
    proxyFailure = new Error("disconnected");

    const ctx = makeContext({
      conversationId: "kind-after-failover",
    });

    const client = getCdpClient(ctx);

    // Before first send, kind reflects the first candidate
    expect(client.kind).toBe("extension");

    // After failover, kind should reflect the local backend
    await client.send("Page.navigate");
    expect(client.kind).toBe("local");
  });

  test("dispose cleans up failed backends from failover chain", async () => {
    makeAvailableProxy();

    // Make extension fail
    proxyFailure = new Error("disconnected");

    const ctx = makeContext({
      conversationId: "dispose-failover",
    });

    const client = getCdpClient(ctx);
    await client.send("Page.navigate");

    // Now dispose -- both the failed extension backend and the
    // successful local backend should be cleaned up.
    client.dispose();

    // The extension client's dispose was already called during
    // failover (via manager.disposeAll()), and local's dispose should
    // be called now
    await Promise.resolve();
    expect(detached).toBe(1);
  });
});

// ── Desktop-auto cdp-inspect for macOS ──────────────────────────────────

describe("desktop-auto cdp-inspect (macOS)", () => {
  beforeEach(() => {
    setCdpInspectEnabled(false);
    setDesktopAutoConfig({ enabled: true, cooldownMs: 30_000 });
    _resetDesktopAutoCooldown();
    _resetHostBridgeCooldown();
    logWarnCalls.length = 0;
    logDebugCalls.length = 0;
  });

  // ── buildCandidateList with desktopAuto ─────────────────────────────

  test("macOS turn includes cdp-inspect candidate even when enabled is false", () => {
    const ctx = makeContext({
      conversationId: "macos-auto",
      transportInterface: "macos",
    });

    const candidates = buildCandidateList(ctx);

    expect(candidates.length).toBe(2);
    expect(candidates[0].kind).toBe("cdp-inspect");
    expect(candidates[0].reason).toContain("desktopAuto");
    expect(candidates[1].kind).toBe("local");
  });

  test("macOS turn with extension available: extension > cdp-inspect > local", () => {
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "macos-all",
      transportInterface: "macos",
    });

    const candidates = buildCandidateList(ctx);

    expect(candidates.length).toBe(3);
    expect(candidates[0].kind).toBe("extension");
    expect(candidates[1].kind).toBe("cdp-inspect");
    expect(candidates[1].reason).toContain("desktopAuto");
    expect(candidates[2].kind).toBe("local");
  });

  test("macOS turn with registry-routed proxy unavailable skips desktop-auto cdp-inspect (extension intent)", () => {
    makeUnavailableProxy();

    const ctx = makeContext({
      conversationId: "macos-proxy-unavailable-no-inspect",
      transportInterface: "macos",
    });

    const candidates = buildCandidateList(ctx);

    // Extension unavailable => cdp-inspect (desktop-auto) + local
    expect(candidates.length).toBe(2);
    expect(candidates[0].kind).toBe("cdp-inspect");
    expect(candidates[1].kind).toBe("local");
  });

  test("macOS turn with singleton proxy unavailable still includes desktop-auto cdp-inspect", () => {
    makeUnavailableProxy();

    const ctx = makeContext({
      conversationId: "macos-proxy-unavailable-inspect-allowed",
      transportInterface: "macos",
    });

    const candidates = buildCandidateList(ctx);

    // Extension unavailable => cdp-inspect (desktop-auto) + local
    expect(candidates.length).toBe(2);
    expect(candidates[0].kind).toBe("cdp-inspect");
    expect(candidates[1].kind).toBe("local");
  });

  test("macOS turn with no proxy still includes desktop-auto cdp-inspect", () => {
    const ctx = makeContext({
      conversationId: "macos-no-proxy-inspect-allowed",
      transportInterface: "macos",
    });

    const candidates = buildCandidateList(ctx);

    // No proxy provisioned => cdp-inspect remains available as fallback
    expect(candidates.length).toBe(2);
    expect(candidates[0].kind).toBe("cdp-inspect");
    expect(candidates[0].reason).toContain("desktopAuto");
    expect(candidates[1].kind).toBe("local");
  });

  test("macOS turn with extension available still includes cdp-inspect as fallback", () => {
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "macos-ext-available-inspect-fallback",
      transportInterface: "macos",
    });

    const candidates = buildCandidateList(ctx);

    // Extension is available => extension + cdp-inspect (desktop-auto) + local
    expect(candidates.length).toBe(3);
    expect(candidates[0].kind).toBe("extension");
    expect(candidates[1].kind).toBe("cdp-inspect");
    expect(candidates[1].reason).toContain("desktopAuto");
    expect(candidates[2].kind).toBe("local");
  });

  test("macOS turn does NOT include cdp-inspect when desktopAuto.enabled is false", () => {
    setDesktopAutoConfig({ enabled: false, cooldownMs: 30_000 });
    const ctx = makeContext({
      conversationId: "macos-no-auto",
      transportInterface: "macos",
    });

    const candidates = buildCandidateList(ctx);

    expect(candidates.length).toBe(1);
    expect(candidates[0].kind).toBe("local");
  });

  test("non-macOS turn does NOT include cdp-inspect when enabled is false", () => {
    const ctx = makeContext({
      conversationId: "cli-no-auto",
      transportInterface: "cli",
    });

    const candidates = buildCandidateList(ctx);

    expect(candidates.length).toBe(1);
    expect(candidates[0].kind).toBe("local");
  });

  test("non-macOS turn without transportInterface does NOT include cdp-inspect", () => {
    const ctx = makeContext({
      conversationId: "no-interface-no-auto",
    });

    const candidates = buildCandidateList(ctx);

    expect(candidates.length).toBe(1);
    expect(candidates[0].kind).toBe("local");
  });

  test("explicit cdpInspect.enabled takes precedence over desktopAuto on macOS", () => {
    setCdpInspectEnabled(true);
    const ctx = makeContext({
      conversationId: "macos-explicit",
      transportInterface: "macos",
    });

    const candidates = buildCandidateList(ctx);

    // Should include cdp-inspect via the explicit path, not desktopAuto
    expect(candidates.length).toBe(2);
    expect(candidates[0].kind).toBe("cdp-inspect");
    expect(candidates[0].reason).toBe("cdpInspect enabled in config");
    expect(candidates[1].kind).toBe("local");
  });

  // ── Cooldown behaviour ──────────────────────────────────────────────

  test("macOS turn skips cdp-inspect when cooldown is active", () => {
    // Record a cooldown
    recordDesktopAutoCooldown();

    const ctx = makeContext({
      conversationId: "macos-cooldown",
      transportInterface: "macos",
    });

    const candidates = buildCandidateList(ctx);

    // Should skip cdp-inspect and only include local
    expect(candidates.length).toBe(1);
    expect(candidates[0].kind).toBe("local");
  });

  test("macOS turn includes cdp-inspect after cooldown expires", () => {
    // Set cooldown to 0 (disabled)
    setDesktopAutoConfig({ enabled: true, cooldownMs: 0 });

    // Record a "cooldown" -- but with cooldownMs=0 it should be ignored
    recordDesktopAutoCooldown();

    const ctx = makeContext({
      conversationId: "macos-expired-cooldown",
      transportInterface: "macos",
    });

    const candidates = buildCandidateList(ctx);

    // cooldownMs=0 means never suppress
    expect(candidates.length).toBe(2);
    expect(candidates[0].kind).toBe("cdp-inspect");
    expect(candidates[1].kind).toBe("local");
  });

  // ── Cooldown recording on transport failures ───────────────────────

  test("desktop-auto cdp-inspect transport failure records cooldown", async () => {
    // Make cdp-inspect fail with transport_error
    disconnect = true;

    const ctx = makeContext({
      conversationId: "macos-cooldown-record",
      transportInterface: "macos",
    });

    const client = getCdpClient(ctx);

    // First send: cdp-inspect fails, falls over to local
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Page.navigate"));
    expect(result).toEqual({ ok: true, via: "local" });

    // Cooldown should now be active
    expect(_getDesktopAutoCooldownSince()).toBeGreaterThan(0);
    expect(isDesktopAutoCooldownActive(30_000)).toBe(true);

    // Subsequent buildCandidateList should skip cdp-inspect
    client.dispose();
    const ctx2 = makeContext({
      conversationId: "macos-after-cooldown",
      transportInterface: "macos",
    });
    const candidates = buildCandidateList(ctx2);
    expect(candidates.length).toBe(1);
    expect(candidates[0].kind).toBe("local");
  });

  test("macOS turn with registry-routed proxy unavailable still tries cdp-inspect (desktop-auto)", async () => {
    makeUnavailableProxy();

    const ctx = makeContext({
      conversationId: "macos-proxy-unavail-route",
      transportInterface: "macos",
    });

    const client = getCdpClient(ctx);

    // Extension unavailable no longer suppresses cdp-inspect — desktop-auto
    // inserts it as a candidate and it succeeds.
    expect(client.kind).toBe("cdp-inspect");
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Page.navigate"));
    expect(result).toEqual({ ok: true, via: "cdp-inspect" });
    expect(probes().length).toBe(1);
    expect(proxyRequests.length).toBe(0);
    expect(localSessions).toBe(0);
    client.dispose();
  });

  test("macOS turn with singleton proxy unavailable still tries cdp-inspect (desktop-auto)", async () => {
    makeUnavailableProxy();

    const ctx = makeContext({
      conversationId: "macos-proxy-unavail-local",
      transportInterface: "macos",
    });

    const client = getCdpClient(ctx);

    // Extension unavailable no longer suppresses cdp-inspect — desktop-auto
    // inserts it as a candidate and it succeeds.
    expect(client.kind).toBe("cdp-inspect");
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Page.navigate"));
    expect(result).toEqual({ ok: true, via: "cdp-inspect" });
    expect(proxyRequests.length).toBe(0);
    expect(probes().length).toBe(1);
    expect(localSessions).toBe(0);
    client.dispose();
  });

  test("explicit config cdp-inspect failure does NOT record desktop-auto cooldown", async () => {
    setCdpInspectEnabled(true);

    // Make cdp-inspect fail with transport_error
    disconnect = true;

    const ctx = makeContext({
      conversationId: "explicit-no-cooldown",
      transportInterface: "macos",
    });

    const client = getCdpClient(ctx);
    z.looseObject({ ok: z.boolean(), via: z.string() }).parse(
      await client.send("Page.navigate"),
    );
    client.dispose();

    // Cooldown should NOT be recorded for explicit config candidates
    expect(_getDesktopAutoCooldownSince()).toBe(0);
  });

  // ── Cooldown utility function tests ─────────────────────────────────

  test("isDesktopAutoCooldownActive returns false when no cooldown recorded", () => {
    expect(isDesktopAutoCooldownActive(30_000)).toBe(false);
  });

  test("isDesktopAutoCooldownActive returns false when cooldownMs is 0", () => {
    recordDesktopAutoCooldown();
    expect(isDesktopAutoCooldownActive(0)).toBe(false);
  });

  test("isDesktopAutoCooldownActive returns true within the window", () => {
    recordDesktopAutoCooldown();
    expect(isDesktopAutoCooldownActive(30_000)).toBe(true);
  });

  test("_resetDesktopAutoCooldown clears the cooldown", () => {
    recordDesktopAutoCooldown();
    expect(isDesktopAutoCooldownActive(30_000)).toBe(true);
    _resetDesktopAutoCooldown();
    expect(isDesktopAutoCooldownActive(30_000)).toBe(false);
    expect(_getDesktopAutoCooldownSince()).toBe(0);
  });
});

// ── Pinned-mode tests ────────────────────────────────────────────────────

describe("pinned-mode selection", () => {
  beforeEach(() => {
    setCdpInspectEnabled(false);
    setDesktopAutoConfig({ enabled: true, cooldownMs: 30_000 });
    _resetDesktopAutoCooldown();
    _resetHostBridgeCooldown();
    logWarnCalls.length = 0;
    logDebugCalls.length = 0;
  });

  // ── Pinned extension ────────────────────────────────────────────────

  test("pinned extension mode routes to extension when proxy is available", async () => {
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "pinned-ext",
    });

    const client = getCdpClient(ctx, { mode: "extension" });
    expect(client.kind).toBe("extension");

    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Page.navigate"));
    expect(result).toEqual({ ok: true, via: "extension" });
    expect(proxyRequests.length).toBe(1);
    expect(localSessions).toBe(0);
    expect(probes().length).toBe(0);
  });

  test("pinned extension mode throws when no proxy is provisioned", () => {
    const ctx = makeContext({ conversationId: "pinned-ext-no-proxy" });

    expect(() => getCdpClient(ctx, { mode: "extension" })).toThrow(CdpError);

    try {
      getCdpClient(ctx, { mode: "extension" });
    } catch (err) {
      assert(err instanceof CdpError, "Expected CdpError");
      const cdpErr = err;
      expect(cdpErr.code).toBe("transport_error");
      expect(cdpErr.message).toContain('Pinned mode "extension" unavailable');
      expect(cdpErr.message).toContain("no Chrome Extension connected");
      expect(cdpErr.attemptDiagnostics).toBeDefined();
      expect(cdpErr.attemptDiagnostics).toHaveLength(1);
      expect(cdpErr.attemptDiagnostics![0].candidateKind).toBe("extension");
      expect(cdpErr.attemptDiagnostics![0].stage).toBe("candidate_selection");
    }
  });

  test("pinned extension mode throws when proxy is present but unavailable", () => {
    makeUnavailableProxy();

    const ctx = makeContext({
      conversationId: "pinned-ext-unavail",
    });

    expect(() => getCdpClient(ctx, { mode: "extension" })).toThrow(CdpError);

    try {
      getCdpClient(ctx, { mode: "extension" });
    } catch (err) {
      if (!(err instanceof CdpError)) {
        throw err;
      }
      const cdpErr = err;
      expect(cdpErr.code).toBe("transport_error");
      expect(cdpErr.message).toContain("no Chrome Extension connected");
      expect(cdpErr.attemptDiagnostics![0].stage).toBe("candidate_selection");
    }
  });

  test("pinned extension mode does NOT fall back to local on transport error", async () => {
    makeAvailableProxy();

    // Make extension fail with transport_error
    proxyFailure = new Error("WS disconnected");

    const ctx = makeContext({
      conversationId: "pinned-ext-no-fallback",
    });

    const client = getCdpClient(ctx, { mode: "extension" });

    await expect(client.send("Page.navigate")).rejects.toMatchObject({
      code: "transport_error",
      message: "WS disconnected",
    });

    // Local and cdp-inspect should NOT have been tried
    expect(localSessions).toBe(0);
    expect(probes().length).toBe(0);
  });

  // ── Pinned cdp-inspect ──────────────────────────────────────────────

  test("pinned cdp-inspect mode routes to cdp-inspect", async () => {
    const ctx = makeContext({ conversationId: "pinned-inspect" });

    const client = getCdpClient(ctx, { mode: "cdp-inspect" });
    expect(client.kind).toBe("cdp-inspect");

    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Page.navigate"));
    expect(result).toEqual({ ok: true, via: "cdp-inspect" });
    expect(probes().length).toBe(1);
    expect(proxyRequests.length).toBe(0);
    expect(localSessions).toBe(0);
  });

  test("pinned cdp-inspect mode does NOT fall back to local on transport error", async () => {
    disconnect = true;

    const ctx = makeContext({ conversationId: "pinned-inspect-no-fb" });
    const client = getCdpClient(ctx, { mode: "cdp-inspect" });

    await expect(client.send("Page.navigate")).rejects.toMatchObject({
      code: "transport_error",
      message: "websocket closed",
    });

    expect(localSessions).toBe(0);
    expect(proxyRequests.length).toBe(0);
  });

  test("pinned cdp-inspect uses config host/port", async () => {
    const ctx = makeContext({ conversationId: "pinned-inspect-cfg" });

    const client = getCdpClient(ctx, { mode: "cdp-inspect" });
    await client.send("Page.navigate");

    expect(probes()[0].url).toBe("http://localhost:9222/json/version");
  });

  // ── Pinned local ────────────────────────────────────────────────────

  test("pinned local mode routes to local", async () => {
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "pinned-local",
    });

    // Even with proxy available, pinned local should skip extension
    const client = getCdpClient(ctx, { mode: "local" });
    expect(client.kind).toBe("local");

    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Runtime.evaluate"));
    expect(result).toEqual({ ok: true, via: "local" });
    expect(localSessions).toBe(1);
    expect(proxyRequests.length).toBe(0);
    expect(probes().length).toBe(0);
  });

  test("pinned local mode does NOT fall back on transport error", async () => {
    launchFailure = "Playwright crashed";

    const ctx = makeContext({ conversationId: "pinned-local-no-fb" });
    const client = getCdpClient(ctx, { mode: "local" });

    await expect(client.send("Page.navigate")).rejects.toMatchObject({
      code: "transport_error",
      message: "Playwright crashed",
    });

    expect(proxyRequests.length).toBe(0);
    expect(probes().length).toBe(0);
  });
});

// ── buildPinnedCandidateList tests ───────────────────────────────────────

describe("buildPinnedCandidateList", () => {
  beforeEach(() => {
    setCdpInspectEnabled(false);
    setDesktopAutoConfig({ enabled: true, cooldownMs: 30_000 });
    _resetDesktopAutoCooldown();
    _resetHostBridgeCooldown();
  });

  test("extension mode produces single extension candidate", () => {
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "bpl-ext",
    });

    const candidates = buildPinnedCandidateList(ctx, "extension");

    expect(candidates).toHaveLength(1);
    expect(candidates[0].kind).toBe("extension");
    expect(candidates[0].reason).toBe("pinned mode: extension");
  });

  test("cdp-inspect mode produces single cdp-inspect candidate", () => {
    const ctx = makeContext({ conversationId: "bpl-inspect" });

    const candidates = buildPinnedCandidateList(ctx, "cdp-inspect");

    expect(candidates).toHaveLength(1);
    expect(candidates[0].kind).toBe("cdp-inspect");
    expect(candidates[0].reason).toBe("pinned mode: cdp-inspect");
  });

  test("local mode produces single local candidate", () => {
    const ctx = makeContext({ conversationId: "bpl-local" });

    const candidates = buildPinnedCandidateList(ctx, "local");

    expect(candidates).toHaveLength(1);
    expect(candidates[0].kind).toBe("local");
    expect(candidates[0].reason).toBe("pinned mode: local");
  });

  test("extension mode throws with diagnostics when proxy absent", () => {
    const ctx = makeContext({ conversationId: "bpl-ext-absent" });

    try {
      buildPinnedCandidateList(ctx, "extension");
      expect(true).toBe(false); // should not reach
    } catch (err) {
      assert(err instanceof CdpError, "Expected CdpError");
      const cdpErr = err;
      expect(cdpErr.code).toBe("transport_error");
      expect(cdpErr.attemptDiagnostics).toHaveLength(1);
      expect(cdpErr.attemptDiagnostics![0]).toMatchObject({
        candidateKind: "extension",
        inclusionReason: "pinned mode: extension",
        stage: "candidate_selection",
        errorCode: "transport_error",
      });
    }
  });

  test("extension mode throws when only macOS SSE bridge is connected", () => {
    // This is the bug case: isAvailable() = true but hasExtensionClient() = false.
    // Before the fix, this would build an extension candidate that silently
    // dispatched to the macOS bridge and failed with a misleading localhost:9222 error.
    makeMacosBridgeOnlyProxy();

    const ctx = makeContext({ conversationId: "bpl-ext-macos-bridge-only" });

    try {
      buildPinnedCandidateList(ctx, "extension");
      expect(true).toBe(false); // should not reach
    } catch (err) {
      assert(err instanceof CdpError, "Expected CdpError");
      const cdpErr = err;
      expect(cdpErr.code).toBe("transport_error");
      expect(cdpErr.message).toContain("no Chrome Extension connected");
    }
  });

  test("host-bridge mode produces single host-bridge candidate when bridge-only", () => {
    makeMacosBridgeOnlyProxy();
    const ctx = makeContext({ conversationId: "bpl-bridge" });

    const candidates = buildPinnedCandidateList(ctx, "host-bridge");

    expect(candidates).toHaveLength(1);
    expect(candidates[0].kind).toBe("host-bridge");
    expect(candidates[0].reason).toContain("pinned mode: host-bridge");
  });

  test("host-bridge mode throws with diagnostics when proxy is unavailable", () => {
    makeUnavailableProxy();
    const ctx = makeContext({ conversationId: "bpl-bridge-absent" });

    try {
      buildPinnedCandidateList(ctx, "host-bridge");
      expect(true).toBe(false); // should not reach
    } catch (err) {
      assert(err instanceof CdpError, "Expected CdpError");
      const cdpErr = err;
      expect(cdpErr.code).toBe("transport_error");
      expect(cdpErr.attemptDiagnostics![0]).toMatchObject({
        candidateKind: "host-bridge",
        stage: "candidate_selection",
      });
    }
  });

  test("host-bridge mode throws when an extension has since connected", () => {
    // The sticky memo says host-bridge but a Chrome Extension is now
    // available. Throwing trips acquireCdpClientWithMode's sticky-fallback
    // retry, which clears the memo and re-runs auto so the conversation
    // upgrades to the extension candidate.
    makeAvailableProxy();
    const ctx = makeContext({ conversationId: "bpl-bridge-ext-upgrade" });

    try {
      buildPinnedCandidateList(ctx, "host-bridge");
      expect(true).toBe(false); // should not reach
    } catch (err) {
      assert(err instanceof CdpError, "Expected CdpError");
      expect(err.message).toContain("a Chrome Extension is now connected");
    }
  });
});

// ── Attempt diagnostics & fallback log tests ─────────────────────────────

describe("attempt diagnostics", () => {
  beforeEach(() => {
    setCdpInspectEnabled(false);
    setDesktopAutoConfig({ enabled: true, cooldownMs: 30_000 });
    _resetDesktopAutoCooldown();
    _resetHostBridgeCooldown();
    logWarnCalls.length = 0;
    logDebugCalls.length = 0;
  });

  test("exhausted candidates error includes full attempt diagnostics", async () => {
    setCdpInspectEnabled(true);
    makeAvailableProxy();

    // Make extension fail
    proxyFailure = new Error("ext disconnected");

    // Make cdp-inspect fail
    disconnect = true;

    // Make local fail too
    launchFailure = "playwright dead";

    const ctx = makeContext({
      conversationId: "diag-all-fail",
    });

    const client = getCdpClient(ctx);

    try {
      await client.send("Page.navigate");
      expect(true).toBe(false); // should not reach
    } catch (err) {
      assert(err instanceof CdpError, "Expected CdpError");
      const cdpErr = err;
      expect(cdpErr.code).toBe("transport_error");
      expect(cdpErr.attemptDiagnostics).toBeDefined();
      expect(cdpErr.attemptDiagnostics).toHaveLength(3);

      // First attempt: extension
      expect(cdpErr.attemptDiagnostics![0]).toMatchObject({
        candidateKind: "extension",
        stage: "send",
        errorCode: "transport_error",
        errorMessage: expect.stringContaining("ext disconnected"),
      });

      // Second attempt: cdp-inspect
      expect(cdpErr.attemptDiagnostics![1]).toMatchObject({
        candidateKind: "cdp-inspect",
        stage: "send",
        errorCode: "transport_error",
        errorMessage: expect.stringContaining("websocket closed"),
      });

      // Third attempt: local
      expect(cdpErr.attemptDiagnostics![2]).toMatchObject({
        candidateKind: "local",
        stage: "send",
        errorCode: "transport_error",
        errorMessage: expect.stringContaining("playwright dead"),
      });
    }
  });

  test("successful fallback still records diagnostics for failed candidates", async () => {
    makeAvailableProxy();

    // Make extension fail
    proxyFailure = new Error("ext down");

    const ctx = makeContext({
      conversationId: "diag-partial",
    });

    const client = getCdpClient(ctx);
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Page.navigate"));
    expect(result).toEqual({ ok: true, via: "local" });

    // The fallback log should have been emitted with attempt data
    const fallbackLogs = logWarnCalls.filter(
      (c) =>
        typeof c.args[1] === "string" &&
        c.args[1].includes("auto-mode fallback"),
    );
    expect(fallbackLogs.length).toBeGreaterThan(0);
  });

  test("auto-mode fallback log includes candidate sequence and failure reasons", async () => {
    setCdpInspectEnabled(true);
    makeAvailableProxy();

    // Make extension fail
    proxyFailure = new Error("WS closed");

    // Make cdp-inspect fail
    disconnect = true;

    const ctx = makeContext({
      conversationId: "diag-log-shape",
    });

    const client = getCdpClient(ctx);
    z.looseObject({ ok: z.boolean(), via: z.string() }).parse(
      await client.send("Page.navigate"),
    );

    // Check that a warn-level log was emitted for the completed fallback
    const completedLogs = logWarnCalls.filter(
      (c) =>
        typeof c.args[1] === "string" &&
        c.args[1].includes("fallback completed"),
    );
    expect(completedLogs.length).toBe(1);

    // Verify the log payload contains the expected structure
    const payload = z
      .object({
        conversationId: z.string(),
        stickyCandidate: z.string(),
        attemptSequence: z.array(
          z.object({
            kind: z.string(),
            errorCode: z.string().optional(),
            stage: z.string(),
          }),
        ),
      })
      .parse(completedLogs[0].args[0]);
    expect(payload.conversationId).toBe("diag-log-shape");
    expect(payload.stickyCandidate).toBe("local");
    expect(Array.isArray(payload.attemptSequence)).toBe(true);
    const seq = payload.attemptSequence;
    expect(seq.length).toBe(3); // extension, cdp-inspect, local
    expect(seq[0].kind).toBe("extension");
    expect(seq[0].errorCode).toBe("transport_error");
    expect(seq[1].kind).toBe("cdp-inspect");
    expect(seq[1].errorCode).toBe("transport_error");
    expect(seq[2].kind).toBe("local");
    expect(seq[2].stage).toBe("success");
  });

  test("pinned mode transport error includes attempt diagnostics on the thrown error", async () => {
    disconnect = true;

    const ctx = makeContext({ conversationId: "pinned-diag" });
    const client = getCdpClient(ctx, { mode: "cdp-inspect" });

    try {
      await client.send("Page.navigate");
      expect(true).toBe(false); // should not reach
    } catch (err) {
      assert(err instanceof CdpError, "Expected CdpError");
      const cdpErr = err;
      expect(cdpErr.attemptDiagnostics).toBeDefined();
      expect(cdpErr.attemptDiagnostics).toHaveLength(1);
      expect(cdpErr.attemptDiagnostics![0]).toMatchObject({
        candidateKind: "cdp-inspect",
        inclusionReason: "pinned mode: cdp-inspect",
        stage: "send",
        errorCode: "transport_error",
      });
    }
  });

  test("construction failure is recorded in attempt diagnostics", async () => {
    const client = buildChainedClient("diag-construction", [
      {
        kind: "local",
        reason: "test construction failure",
        create() {
          throw new Error("Config missing");
        },
      },
    ]);
    await expect(client.send("Page.navigate")).rejects.toMatchObject({
      attemptDiagnostics: [
        expect.objectContaining({
          candidateKind: "local",
          errorCode: "transport_error",
        }),
      ],
    });
  });
  test("cdp_error on single-candidate list includes diagnostics", async () => {
    protocolFailure = "Protocol error -32000";

    const ctx = makeContext({ conversationId: "diag-cdp-err" });
    const client = getCdpClient(ctx);

    try {
      await client.send("Page.navigate");
      expect(true).toBe(false);
    } catch (err) {
      if (!(err instanceof CdpError)) {
        throw err;
      }
      const cdpErr = err;
      expect(cdpErr.code).toBe("cdp_error");
      expect(cdpErr.attemptDiagnostics).toBeDefined();
      expect(cdpErr.attemptDiagnostics).toHaveLength(1);
      expect(cdpErr.attemptDiagnostics![0]).toMatchObject({
        candidateKind: "local",
        stage: "send",
        errorCode: "cdp_error",
      });
    }
  });
});

// ── No-fallback guarantees for pinned modes ──────────────────────────────

describe("no-fallback guarantees", () => {
  beforeEach(() => {
    setCdpInspectEnabled(false);
    setDesktopAutoConfig({ enabled: true, cooldownMs: 30_000 });
    _resetDesktopAutoCooldown();
    logWarnCalls.length = 0;
  });

  test("pinned extension: only one candidate is ever constructed", async () => {
    makeAvailableProxy();

    // Make extension fail
    proxyFailure = new Error("failed");

    const ctx = makeContext({
      conversationId: "nofb-ext",
    });
    const client = getCdpClient(ctx, { mode: "extension" });

    await expect(client.send("Page.navigate")).rejects.toThrow();

    expect(proxyRequests.length).toBe(1);
    expect(probes().length).toBe(0);
    expect(localSessions).toBe(0);
  });

  test("pinned cdp-inspect: only one candidate is ever constructed", async () => {
    disconnect = true;

    const ctx = makeContext({ conversationId: "nofb-inspect" });
    const client = getCdpClient(ctx, { mode: "cdp-inspect" });

    await expect(client.send("Page.navigate")).rejects.toThrow();

    expect(probes().length).toBe(1);
    expect(proxyRequests.length).toBe(0);
    expect(localSessions).toBe(0);
  });

  test("pinned local: only one candidate is ever constructed", async () => {
    launchFailure = "failed";

    const ctx = makeContext({ conversationId: "nofb-local" });
    const client = getCdpClient(ctx, { mode: "local" });

    await expect(client.send("Page.navigate")).rejects.toThrow();

    expect(localSessions).toBe(1);
    expect(proxyRequests.length).toBe(0);
    expect(probes().length).toBe(0);
  });

  test("pinned modes do not emit auto-mode fallback logs", async () => {
    launchFailure = "failed";

    const ctx = makeContext({ conversationId: "nofb-no-log" });
    const client = getCdpClient(ctx, { mode: "local" });

    await expect(client.send("Page.navigate")).rejects.toThrow();

    // No warn-level fallback logs should have been emitted
    const fallbackLogs = logWarnCalls.filter(
      (c) =>
        typeof c.args[1] === "string" &&
        c.args[1].includes("auto-mode fallback"),
    );
    expect(fallbackLogs.length).toBe(0);
  });
});

// ── macOS host-browser proxy backend selection ─────────────────────────
//
// Verify that macOS turns can use the host browser proxy without requiring
// extension registry connectivity. When a HostBrowserProxy is provisioned
// via the SSE sender path (no extension), the factory should select
// extension as the top candidate (because the singleton proxy is available).
// When both proxy and fallback backends exist, selection is deterministic:
// extension > cdp-inspect > local.

describe("macOS host-browser proxy without extension registry", () => {
  beforeEach(() => {
    setCdpInspectEnabled(false);
    setDesktopAutoConfig({ enabled: true, cooldownMs: 30_000 });
    _resetDesktopAutoCooldown();
    _resetHostBridgeCooldown();
    logWarnCalls.length = 0;
    logDebugCalls.length = 0;
  });

  test("macOS turn with SSE-provisioned hostBrowserProxy selects extension backend", async () => {
    // Simulates macOS provisioning a HostBrowserProxy via SSE (no extension
    // registry connection). The proxy is available so extension is selected.
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "macos-sse-proxy",
      transportInterface: "macos",
    });

    const client = getCdpClient(ctx);

    expect(client.kind).toBe("extension");
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(
        await client.send("Page.navigate", { url: "https://example.com" }),
      );
    expect(result).toEqual({ ok: true, via: "extension" });
    expect(proxyRequests.length).toBe(1);
  });

  test("macOS turn with both proxy and cdp-inspect produces deterministic 3-candidate chain", () => {
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "macos-deterministic",
      transportInterface: "macos",
    });

    const candidates = buildCandidateList(ctx);

    // Deterministic order: extension > cdp-inspect (desktop-auto) > local
    expect(candidates.length).toBe(3);
    expect(candidates[0].kind).toBe("extension");
    expect(candidates[1].kind).toBe("cdp-inspect");
    expect(candidates[2].kind).toBe("local");
  });

  test("macOS turn without proxy falls through to cdp-inspect then local", () => {
    const ctx = makeContext({
      conversationId: "macos-no-proxy-fallback",
      transportInterface: "macos",
    });

    const candidates = buildCandidateList(ctx);

    // No proxy => skip extension, desktop-auto cdp-inspect + local
    expect(candidates.length).toBe(2);
    expect(candidates[0].kind).toBe("cdp-inspect");
    expect(candidates[1].kind).toBe("local");
  });

  test("non-macOS interface with proxy still selects extension (unchanged behavior)", async () => {
    // Verify non-macOS interfaces are unaffected by the macOS host-browser
    // enablement — proxy presence drives extension selection regardless of
    // interface.
    makeAvailableProxy();

    const ctx = makeContext({
      conversationId: "non-macos-proxy",
      transportInterface: "cli",
    });

    const client = getCdpClient(ctx);

    expect(client.kind).toBe("extension");
    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(await client.send("Page.navigate"));
    expect(result).toEqual({ ok: true, via: "extension" });
  });
  test("setCdpSessionId is forwarded to the underlying client through buildChainedClient", async () => {
    // This test exercises the real chained-client path that integrates
    // the extension CdpClient. Without it, the test suite would only ever
    // instantiate getCdpClient(), which returns the scopedClient directly.
    // buildChainedClient (used by the navigator executor) wraps that
    // client and must forward setCdpSessionId calls to the underlying
    // extension client — otherwise --new-tab would silently fail to
    // re-target CDP commands.
    makeAvailableProxy();

    const ctx = makeContext({ conversationId: "set-session-id-test" });
    const client = getCdpClient(ctx);
    // The scopedClient should expose setCdpSessionId (which it didn't
    // before the fix).
    expect(typeof client.setCdpSessionId).toBe("function");
    // Call it; it should reach the underlying extension client without error.
    const newTabId = "12345";
    await client.send("Cadet.createTab", {});
    client.setCdpSessionId(newTabId);

    const result = z
      .looseObject({ ok: z.boolean(), via: z.string() })
      .parse(
        await client.send("Page.navigate", { url: "https://example.com" }),
      );
    expect(result).toEqual({ ok: true, via: "extension" });
    expect(proxyRequests.at(-1)?.[0].cdpSessionId).toBe(newTabId);
  });
});

describe("native renderer browser compatibility", () => {
  beforeEach(() => {
    setCdpInspectEnabled(false);
    setDesktopAutoConfig({ enabled: true, cooldownMs: 30_000 });
    _resetDesktopAutoCooldown();
    _resetHostBridgeCooldown();
  });
  test.each(["macos", "windows"] as const)(
    "%s web renderer sends CDP to the connected host bridge",
    async (clientOs) => {
      makeMacosBridgeOnlyProxy();
      const client = getCdpClient(
        makeContext({
          conversationId: "conv-native",
          transportInterface: "web",
          clientOs,
        }),
      );
      try {
        expect(await client.send("Page.getFrameTree", {})).toMatchObject({
          via: "host-bridge",
        });
      } finally {
        client.dispose();
      }
    },
  );

  test.each(["macos", "windows"] as const)(
    "%s web renderer keeps the existing Playwright fallback without a bridge",
    async (clientOs) => {
      const client = getCdpClient(
        makeContext({
          conversationId: "conv-native",
          transportInterface: "web",
          clientOs,
        }),
      );
      try {
        expect(await client.send("Page.getFrameTree", {})).toMatchObject({
          via: "local",
        });
      } finally {
        client.dispose();
      }
    },
  );

  test("explicit Playwright choice overrides the native browser default", async () => {
    makeMacosBridgeOnlyProxy();
    const client = getCdpClient(
      makeContext({
        conversationId: "conv-native",
        transportInterface: "web",
        clientOs: "windows",
      }),
      { mode: "local" },
    );
    try {
      expect(await client.send("Page.getFrameTree", {})).toMatchObject({
        via: "local",
      });
    } finally {
      client.dispose();
    }
  });
});
