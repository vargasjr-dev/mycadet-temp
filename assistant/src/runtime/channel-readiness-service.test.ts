import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { ChannelId } from "@mycadet/service-contracts/channels";

import { fetchMock } from "../__tests__/helpers/fetch-mock.js";
import {
  reseedMemorySecureKeys,
  useMemorySecureKeys,
} from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { credentialKey } from "../security/credential-key.js";
import type { TelegramWebhookHealthResult } from "../telegram/webhook-health.js";
import {
  ChannelReadinessService,
  createReadinessService,
  REMOTE_TTL_MS,
} from "./channel-readiness-service.js";
import type {
  ChannelProbe,
  ReadinessCheckResult,
} from "./channel-readiness-types.js";

const mockSecureKeys = useMemorySecureKeys();
let mockHasTwilioCredentials: boolean;
let mockGetIsPlatform: boolean;
/** Platform credentials present: base URL + assistant ID + assistant API key. */
let mockPlatformConnected: boolean;

mock.module("../calls/twilio-rest.js", () => ({
  getPhoneNumberSid: async () => null,
  getTwilioCredentials: () => ({
    accountSid: "AC_test",
    authToken: "test-auth-token",
  }),
  hasTwilioCredentials: () => mockHasTwilioCredentials,
}));

mock.module("../config/env-registry.js", () => ({
  getIsCloud: () => mockGetIsPlatform,
}));

// Spread the real module: replacing it wholesale drops the exports peer test
// files import from it, which breaks their named-import validation whenever
// this mock wins evaluation in a combined run.
const actualRegistration =
  await import("../inbound/cloud-callback-registration.js");
mock.module("../inbound/cloud-callback-registration.js", () => ({
  ...actualRegistration,
  resolveCloudCallbackRegistrationContext: async () => ({
    isPlatform: mockGetIsPlatform,
    cloudBaseUrl: "https://cloud.mycadet.ai",
    assistantId: mockPlatformConnected ? "assistant-123" : "",
    hasAssistantApiKey: mockPlatformConnected,
    authHeader: mockPlatformConnected ? "Api-Key secret" : null,
    enabled: mockPlatformConnected,
  }),
}));

mock.module("./channel-invite-transports/whatsapp.js", () => ({
  resolveWhatsAppDisplayNumber: () => "",
}));

// ── Test helpers ────────────────────────────────────────────────────────────

function makeProbe(
  channel: ChannelId,
  localResults: ReadinessCheckResult[],
  remoteResults?: ReadinessCheckResult[],
): ChannelProbe & { localCallCount: number; remoteCallCount: number } {
  const probe = {
    channel,
    localCallCount: 0,
    remoteCallCount: 0,
    runLocalChecks(): ReadinessCheckResult[] {
      probe.localCallCount++;
      return localResults;
    },
    ...(remoteResults !== undefined
      ? {
          async runRemoteChecks(): Promise<ReadinessCheckResult[]> {
            probe.remoteCallCount++;
            return remoteResults;
          },
        }
      : {}),
  };
  return probe;
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("ChannelReadinessService", () => {
  let service: ChannelReadinessService;

  beforeEach(() => {
    service = new ChannelReadinessService();
    // Reset the seeded config sections to their empty (all-defaults) state.
    setConfig("twilio", {});
    setConfig("ingress", {});
    reseedMemorySecureKeys(mockSecureKeys);
    mockHasTwilioCredentials = false;
    mockGetIsPlatform = false;
    mockPlatformConnected = false;
  });

  test("local checks run on every call (no caching of local results)", async () => {
    const probe = makeProbe("phone", [
      { name: "creds", passed: true, message: "ok" },
    ]);
    service.registerProbe(probe);

    await service.getReadiness("phone");
    await service.getReadiness("phone");

    expect(probe.localCallCount).toBe(2);
  });

  test("cache miss runs local checks and returns snapshot", async () => {
    const probe = makeProbe("phone", [
      { name: "creds", passed: true, message: "ok" },
      { name: "phone", passed: false, message: "missing" },
    ]);
    service.registerProbe(probe);

    const [snapshot] = await service.getReadiness("phone");

    expect(probe.localCallCount).toBe(1);
    expect(snapshot.channel).toBe("phone");
    expect(snapshot.ready).toBe(false);
    expect(snapshot.localChecks).toHaveLength(2);
    expect(snapshot.reasons).toEqual([{ code: "phone", text: "missing" }]);
  });

  test("includeRemote=true runs remote checks on cache miss", async () => {
    const probe = makeProbe(
      "phone",
      [{ name: "creds", passed: true, message: "ok" }],
      [{ name: "api_check", passed: true, message: "remote ok" }],
    );
    service.registerProbe(probe);

    const [snapshot] = await service.getReadiness("phone", true);

    expect(probe.remoteCallCount).toBe(1);
    expect(snapshot.remoteChecks).toHaveLength(1);
    expect(snapshot.remoteChecks![0].passed).toBe(true);
  });

  test("cached remote checks reused within TTL", async () => {
    const probe = makeProbe(
      "phone",
      [{ name: "creds", passed: true, message: "ok" }],
      [{ name: "api_check", passed: true, message: "remote ok" }],
    );
    service.registerProbe(probe);

    // First call populates cache
    await service.getReadiness("phone", true);
    expect(probe.remoteCallCount).toBe(1);

    // Second call within TTL should reuse cache
    const [snapshot] = await service.getReadiness("phone", true);
    expect(probe.remoteCallCount).toBe(1);
    expect(snapshot.remoteChecks).toHaveLength(1);
  });

  test("stale cache triggers remote check re-run", async () => {
    const probe = makeProbe(
      "phone",
      [{ name: "creds", passed: true, message: "ok" }],
      [{ name: "api_check", passed: true, message: "remote ok" }],
    );
    service.registerProbe(probe);

    // First call
    await service.getReadiness("phone", true);
    expect(probe.remoteCallCount).toBe(1);

    // Manually age the cached snapshot beyond TTL
    const cached = service["snapshots"].get("phone::__default__")!;
    cached.checkedAt = Date.now() - REMOTE_TTL_MS - 1;

    // Second call should re-run remote checks
    await service.getReadiness("phone", true);
    expect(probe.remoteCallCount).toBe(2);
  });

  test("invalidateChannel clears cache for specific channel", async () => {
    const probe = makeProbe(
      "phone",
      [{ name: "creds", passed: true, message: "ok" }],
      [{ name: "api_check", passed: true, message: "remote ok" }],
    );
    service.registerProbe(probe);

    await service.getReadiness("phone", true);
    expect(probe.remoteCallCount).toBe(1);

    service.invalidateChannel("phone");

    // After invalidation, remote checks should run again
    await service.getReadiness("phone", true);
    expect(probe.remoteCallCount).toBe(2);
  });

  test("invalidateAll clears all cached snapshots", async () => {
    const voiceProbe = makeProbe(
      "phone",
      [{ name: "creds", passed: true, message: "ok" }],
      [{ name: "api", passed: true, message: "ok" }],
    );
    const telegramProbe = makeProbe(
      "telegram",
      [{ name: "token", passed: true, message: "ok" }],
      [{ name: "webhook", passed: true, message: "ok" }],
    );
    service.registerProbe(voiceProbe);
    service.registerProbe(telegramProbe);

    await service.getReadiness(undefined, true);
    expect(voiceProbe.remoteCallCount).toBe(1);
    expect(telegramProbe.remoteCallCount).toBe(1);

    service.invalidateAll();

    await service.getReadiness(undefined, true);
    expect(voiceProbe.remoteCallCount).toBe(2);
    expect(telegramProbe.remoteCallCount).toBe(2);
  });

  test("unknown channel returns unsupported_channel reason", async () => {
    const [snapshot] = await service.getReadiness("carrier_pigeon");

    expect<string>(snapshot.channel).toBe("carrier_pigeon");
    expect(snapshot.ready).toBe(false);
    expect(snapshot.reasons).toEqual([
      {
        code: "unsupported_channel",
        text: "Channel carrier_pigeon is not supported",
      },
    ]);
    expect(snapshot.localChecks).toHaveLength(0);
  });

  test("all checks passing yields ready=true", async () => {
    const probe = makeProbe("telegram", [
      { name: "a", passed: true, message: "ok" },
      { name: "b", passed: true, message: "ok" },
    ]);
    service.registerProbe(probe);

    const [snapshot] = await service.getReadiness("telegram");

    expect(snapshot.ready).toBe(true);
    expect(snapshot.reasons).toHaveLength(0);
  });

  test("telegram readiness accepts managed callback routing when ingress is absent", async () => {
    mockGetIsPlatform = true;
    mockSecureKeys[credentialKey("telegram", "bot_token")] = "123:abc";
    mockSecureKeys[credentialKey("telegram", "webhook_secret")] = "secret";

    const readiness = createReadinessService();
    const [snapshot] = await readiness.getReadiness("telegram");

    expect(snapshot.ready).toBe(true);
    expect(snapshot.localChecks).toContainEqual({
      name: "ingress",
      passed: true,
      message: "Managed platform callback routing is configured",
    });
  });

  test("phone readiness accepts managed callback routing when ingress is absent", async () => {
    mockGetIsPlatform = true;
    mockHasTwilioCredentials = true;
    setConfig("twilio", { phoneNumber: "+15550123" });

    const readiness = createReadinessService();
    const [snapshot] = await readiness.getReadiness("phone");

    expect(snapshot.ready).toBe(true);
    expect(snapshot.localChecks).toContainEqual({
      name: "ingress",
      passed: true,
      message: "Managed platform callback routing is configured",
    });
  });

  test("telegram readiness accepts a cloud-connected assistant with no ingress", async () => {
    // LUM-2882: `webhooks register telegram` resolves a cloud callback URL
    // in this configuration, so reporting missing ingress here would hide a
    // registration that is really in place (or really broken).
    mockPlatformConnected = true;
    mockSecureKeys[credentialKey("telegram", "bot_token")] = "123:abc";
    mockSecureKeys[credentialKey("telegram", "webhook_secret")] = "secret";

    const readiness = createReadinessService();
    const [snapshot] = await readiness.getReadiness("telegram");

    expect(snapshot.ready).toBe(true);
    expect(snapshot.localChecks).toContainEqual({
      name: "ingress",
      passed: true,
      message: "Managed platform callback routing is configured",
    });
  });

  test("phone readiness accepts a cloud-connected assistant with no ingress", async () => {
    mockPlatformConnected = true;
    mockHasTwilioCredentials = true;
    setConfig("twilio", { phoneNumber: "+15550123" });

    const readiness = createReadinessService();
    const [snapshot] = await readiness.getReadiness("phone");

    expect(snapshot.ready).toBe(true);
    expect(snapshot.localChecks).toContainEqual({
      name: "ingress",
      passed: true,
      message: "Managed platform callback routing is configured",
    });
  });

  test("configured ingress beats the cloud-connected fallback", async () => {
    // Any logged-in local assistant holds cloud credentials for the LLM
    // proxy. Reporting managed routing here would mislabel a webhook that
    // `webhooks register` resolves to the self-hosted URL.
    mockPlatformConnected = true;
    mockSecureKeys[credentialKey("telegram", "bot_token")] = "123:abc";
    mockSecureKeys[credentialKey("telegram", "webhook_secret")] = "secret";
    setConfig("ingress", { publicBaseUrl: "https://tunnel.example.com" });

    const readiness = createReadinessService();
    const [snapshot] = await readiness.getReadiness("telegram");

    expect(snapshot.ready).toBe(true);
    expect(snapshot.localChecks).toContainEqual({
      name: "ingress",
      passed: true,
      message: "Public ingress URL is configured",
    });
  });

  test("explicit ingress opt-out blocks the cloud-connected fallback", async () => {
    // Switching ingress off is a decision not to accept inbound webhooks, not
    // an invitation to route them through the cloud instead.
    mockPlatformConnected = true;
    mockSecureKeys[credentialKey("telegram", "bot_token")] = "123:abc";
    mockSecureKeys[credentialKey("telegram", "webhook_secret")] = "secret";
    setConfig("ingress", { enabled: false });

    const readiness = createReadinessService();
    const [snapshot] = await readiness.getReadiness("telegram");

    expect(snapshot.ready).toBe(false);
    expect(snapshot.reasons).toContainEqual({
      code: "ingress",
      text: "No public ingress URL or managed callback route is configured",
    });
  });

  test("email readiness accepts a cloud-connected assistant with no ingress", async () => {
    // Inbound email arrives through the cloud callback route the gateway
    // registers (`registerEmailCallbackRoute`, the same pattern as Telegram),
    // so a cloud-connected assistant with no public ingress URL still
    // receives email and must not report missing ingress.
    mockPlatformConnected = true;

    const readiness = createReadinessService();
    const [snapshot] = await readiness.getReadiness("email");

    expect(snapshot.localChecks).toContainEqual({
      name: "ingress",
      passed: true,
      message: "Managed platform callback routing is configured",
    });
  });

  test("email readiness reports missing ingress when nothing can route inbound", async () => {
    mockPlatformConnected = false;

    const readiness = createReadinessService();
    const [snapshot] = await readiness.getReadiness("email");

    expect(snapshot.localChecks).toContainEqual({
      name: "ingress",
      passed: false,
      message: "No public ingress URL or managed callback route is configured",
    });
  });

  test("phone readiness accepts configured public ingress", async () => {
    mockHasTwilioCredentials = true;
    setConfig("twilio", { phoneNumber: "+15550123" });
    setConfig("ingress", { publicBaseUrl: "https://twilio.example.com" });

    const readiness = createReadinessService();
    const [snapshot] = await readiness.getReadiness("phone");

    expect(snapshot.ready).toBe(true);
    expect(snapshot.localChecks).toContainEqual({
      name: "ingress",
      passed: true,
      message: "Twilio public ingress URL is configured",
    });
  });

  test("phone readiness fails when publicBaseUrl is whitespace only", async () => {
    mockHasTwilioCredentials = true;
    setConfig("twilio", { phoneNumber: "+15550123" });
    // Schema-invalid on purpose: the ingress probe reads the RAW config file
    // (loadRawConfig), which is exactly where a hand-edited whitespace URL
    // would live. The validated getConfig() view strips it back to "".
    setConfig("ingress", { publicBaseUrl: "   " });

    const readiness = createReadinessService();
    const [snapshot] = await readiness.getReadiness("phone");

    expect(snapshot.ready).toBe(false);
    expect(snapshot.reasons).toContainEqual({
      code: "ingress",
      text: "No Twilio public ingress URL or managed callback route is configured",
    });
  });

  test("telegram readiness fails when publicBaseUrl is empty", async () => {
    mockSecureKeys[credentialKey("telegram", "bot_token")] = "123:abc";
    mockSecureKeys[credentialKey("telegram", "webhook_secret")] = "secret";
    setConfig("ingress", { publicBaseUrl: "" });

    const readiness = createReadinessService();
    const [snapshot] = await readiness.getReadiness("telegram");

    expect(snapshot.ready).toBe(false);
    expect(snapshot.reasons).toContainEqual({
      code: "ingress",
      text: "No public ingress URL or managed callback route is configured",
    });
  });

  test("getReadiness with no channel returns all registered channels", async () => {
    service.registerProbe(
      makeProbe("phone", [{ name: "a", passed: true, message: "ok" }]),
    );
    service.registerProbe(
      makeProbe("telegram", [{ name: "b", passed: true, message: "ok" }]),
    );

    const snapshots = await service.getReadiness();

    expect(snapshots).toHaveLength(2);
    const channels = snapshots.map((s) => s.channel).sort();
    expect(channels).toEqual(["phone", "telegram"]);
  });

  test("cached remote checks preserve original checkedAt (TTL not reset on reuse)", async () => {
    const probe = makeProbe(
      "phone",
      [{ name: "creds", passed: true, message: "ok" }],
      [{ name: "api_check", passed: true, message: "remote ok" }],
    );
    service.registerProbe(probe);

    // First call populates cache with freshly fetched remote checks
    const [first] = await service.getReadiness("phone", true);
    const originalCheckedAt = first.checkedAt;
    expect(probe.remoteCallCount).toBe(1);

    // Second call within TTL reuses cache — checkedAt must stay at the original value
    const [second] = await service.getReadiness("phone", true);
    expect(probe.remoteCallCount).toBe(1);
    expect(second.checkedAt).toBe(originalCheckedAt);
  });

  test("includeRemote runs remote checks when cache exists without remote data", async () => {
    const probe = makeProbe(
      "phone",
      [{ name: "creds", passed: true, message: "ok" }],
      [{ name: "api_check", passed: true, message: "remote ok" }],
    );
    service.registerProbe(probe);

    // First call without includeRemote — cache has no remote data
    await service.getReadiness("phone", false);
    expect(probe.remoteCallCount).toBe(0);

    // Second call with includeRemote — should run remote checks even though
    // the cached snapshot exists (because it has no remoteChecks)
    const [snapshot] = await service.getReadiness("phone", true);
    expect(probe.remoteCallCount).toBe(1);
    expect(snapshot.remoteChecks).toHaveLength(1);
    expect(snapshot.remoteChecks![0].passed).toBe(true);
  });

  test("failed remote check makes channel not ready", async () => {
    const probe = makeProbe(
      "phone",
      [{ name: "creds", passed: true, message: "ok" }],
      [{ name: "api_check", passed: false, message: "API unreachable" }],
    );
    service.registerProbe(probe);

    const [snapshot] = await service.getReadiness("phone", true);

    expect(snapshot.ready).toBe(false);
    expect(snapshot.reasons).toEqual([
      { code: "api_check", text: "API unreachable" },
    ]);
  });

  test("fresh cached remote failures do not affect local-only readiness", async () => {
    const probe = makeProbe(
      "phone",
      [{ name: "creds", passed: true, message: "ok" }],
      [{ name: "api_check", passed: false, message: "API unreachable" }],
    );
    service.registerProbe(probe);

    // Prime remote cache with a failing check
    await service.getReadiness("phone", true);

    // Immediately call with includeRemote=false (cache is still fresh within TTL).
    // The cached remote failure should be surfaced for visibility but must NOT
    // affect readiness when the caller explicitly opted out of remote checks.
    const [snapshot] = await service.getReadiness("phone", false);
    expect(snapshot.ready).toBe(true);
    expect(snapshot.reasons).toEqual([]);
    // Remote checks are still visible for informational purposes
    expect(snapshot.remoteChecks).toHaveLength(1);
    expect(snapshot.remoteChecks![0].passed).toBe(false);
  });

  test("stale cached remote failures do not affect local-only readiness", async () => {
    const probe = makeProbe(
      "phone",
      [{ name: "creds", passed: true, message: "ok" }],
      [{ name: "api_check", passed: false, message: "API unreachable" }],
    );
    service.registerProbe(probe);

    // Prime remote cache with a failing check
    await service.getReadiness("phone", true);

    // Age snapshot beyond TTL so remote checks are stale
    const cached = service["snapshots"].get("phone::__default__")!;
    cached.checkedAt = Date.now() - REMOTE_TTL_MS - 1;

    // Local-only call should not be blocked by stale remote failure
    const [snapshot] = await service.getReadiness("phone", false);
    expect(snapshot.stale).toBe(true);
    expect(snapshot.ready).toBe(true);
    expect(snapshot.reasons).toEqual([]);
  });

  test("remote cache uses fixed internal scope (no per-assistantId scoping)", async () => {
    const probe = makeProbe(
      "phone",
      [{ name: "local", passed: true, message: "ok" }],
      [{ name: "remote", passed: true, message: "ok" }],
    );
    service.registerProbe(probe);

    // All calls share the same cache key since there is no assistantId dimension
    await service.getReadiness("phone", true);
    await service.getReadiness("phone", true);

    expect(probe.remoteCallCount).toBe(1);
  });
});

describe("setup progress and operational health are separate axes", () => {
  const configured = (name: string): ReadinessCheckResult => ({
    name,
    passed: true,
    message: "configured",
  });

  test("a configured channel whose delivery fails is set up, not half set up", () => {
    // The defect this separates: telling the owner of a fully configured
    // channel to finish setup sends them to fix the one thing that is not
    // broken. Setup is done; delivery is down.
    const service = new ChannelReadinessService();
    service.registerProbe(
      makeProbe(
        "phone",
        [configured("creds")],
        [
          {
            name: "inbound_delivery",
            passed: false,
            message: "nothing is arriving",
            kind: "operational",
          },
        ],
      ),
    );

    return service.getReadiness("phone", true).then(([snapshot]) => {
      expect(snapshot.setupStatus).toBe("ready");
      expect(snapshot.health).toBe("failing");
      expect(snapshot.ready).toBe(false);
    });
  });

  test("a delivery check that establishes nothing reads unknown, not failing", async () => {
    const service = new ChannelReadinessService();
    service.registerProbe(
      makeProbe(
        "phone",
        [configured("creds")],
        [
          {
            name: "inbound_delivery",
            passed: true,
            indeterminate: true,
            message: "could not reach the provider",
            kind: "operational",
          },
        ],
      ),
    );

    const [snapshot] = await service.getReadiness("phone", true);
    expect(snapshot.setupStatus).toBe("ready");
    expect(snapshot.health).toBe("unknown");
    // Unknown is not proof, so it cannot make the channel ready, and it is
    // not a fault, so it must not be reported as one.
    expect(snapshot.ready).toBe(false);
    expect(snapshot.reasons).toEqual([]);
  });

  test("a channel that measures nothing operational reports no health at all", async () => {
    // Absent, not "unknown": nothing was asked, so nothing is claimed, and
    // readiness rests on configuration alone. This is the shape every channel
    // without a delivery check still has today.
    const service = new ChannelReadinessService();
    service.registerProbe(makeProbe("phone", [configured("creds")]));

    const [snapshot] = await service.getReadiness("phone", true);
    expect(snapshot.health).toBeUndefined();
    expect(snapshot.setupStatus).toBe("ready");
    expect(snapshot.ready).toBe(true);
  });

  test("incomplete configuration still reads incomplete", async () => {
    const service = new ChannelReadinessService();
    service.registerProbe(
      makeProbe("phone", [
        configured("creds"),
        { name: "ingress", passed: false, message: "no public URL" },
      ]),
    );

    const [snapshot] = await service.getReadiness("phone", true);
    expect(snapshot.setupStatus).toBe("incomplete");
    expect(snapshot.ready).toBe(false);
  });

  test("an untouched channel is not_configured, not incomplete", async () => {
    const service = new ChannelReadinessService();
    service.registerProbe(
      makeProbe("phone", [
        { name: "creds", passed: false, message: "not configured" },
      ]),
    );

    const [snapshot] = await service.getReadiness("phone", true);
    expect(snapshot.setupStatus).toBe("not_configured");
    expect(snapshot.ready).toBe(false);
  });

  test("ready still means every check verified, exactly as before", async () => {
    // The safety property for this change: splitting the derivation must not
    // move `ready` for any input, because the CLI and the web both gate on it.
    const service = new ChannelReadinessService();
    service.registerProbe(
      makeProbe(
        "phone",
        [configured("creds")],
        [
          {
            name: "inbound_delivery",
            passed: true,
            message: "arriving",
            kind: "operational",
          },
        ],
      ),
    );

    const [snapshot] = await service.getReadiness("phone", true);
    expect(snapshot.ready).toBe(true);
    expect(snapshot.health).toBe("ok");
  });
});

// Spread the real module: mocks are shared across files in a combined run,

type SocketHealth = {
  channel: string;
  status: "connected" | "disconnected" | "not_configured" | "unsupported";
  lastLivenessAt?: number;
};
let socketHealth: SocketHealth | Error;

const originalFetch = globalThis.fetch;
let fetchCalls: Array<{ url: string; init?: RequestInit }>;
let fetchHandler: (
  url: string,
  init?: RequestInit,
) => { ok: boolean; body: unknown; scopes?: string };

beforeEach(() => {
  reseedMemorySecureKeys(mockSecureKeys);
  // Reset the seeded slack section to its empty (all-defaults) state.
  setConfig("slack", {});
  mockHasTwilioCredentials = false;
  fetchCalls = [];
  fetchHandler = () => ({ ok: true, body: { ok: true } });
  socketHealth = { channel: "slack", status: "connected" };
  globalThis.fetch = fetchMock(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      fetchCalls.push({ url, init });
      const { ok, body, scopes } = fetchHandler(url, init);
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      // Slack stamps the granted scopes on every Web API response.
      if (scopes !== undefined) {
        headers["x-oauth-scopes"] = scopes;
      }
      return new Response(JSON.stringify(body), {
        status: ok ? 200 : 500,
        headers,
      });
    },
  );
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function runSlackRemoteProbe() {
  const { createReadinessService } =
    await import("./channel-readiness-service.js");
  const service = createReadinessService();
  return service.getReadiness("slack", true);
}

describe("slack remote probe (auth.test)", () => {
  test("reports skipped when no bot_token is stored", async () => {
    const [snapshot] = await runSlackRemoteProbe();
    const remote = snapshot.remoteChecks ?? [];
    expect(remote.length).toBeGreaterThan(0);
    expect(remote[0].name).toBe("auth_test");
    expect(remote[0].passed).toBe(false);
    expect(remote[0].message).toMatch(/no bot_token/i);
    // fetch must not be called when there is no token
    expect(fetchCalls.length).toBe(0);
  });

  test("passes when Slack auth.test returns ok and workspaces match", async () => {
    mockSecureKeys[credentialKey("slack_channel", "bot_token")] = "xoxb-fake";
    setConfig("slack", { teamId: "T123" });
    fetchHandler = () => ({
      ok: true,
      body: { ok: true, team_id: "T123", team: "acme", user: "apollobot" },
    });

    const [snapshot] = await runSlackRemoteProbe();
    const remote = snapshot.remoteChecks ?? [];
    const authTest = remote.find((c) => c.name === "auth_test")!;
    const wsMatch = remote.find((c) => c.name === "workspace_match")!;

    expect(authTest.passed).toBe(true);
    expect(authTest.message).toContain("acme");
    expect(wsMatch.passed).toBe(true);

    // The first slack fetch should hit auth.test
    expect(fetchCalls[0].url).toBe("https://slack.com/api/auth.test");
    expect(fetchCalls[0].init?.headers).toHaveProperty(
      "Authorization",
      "Bearer xoxb-fake",
    );
  });

  test("fails when Slack auth.test rejects the bot_token", async () => {
    mockSecureKeys[credentialKey("slack_channel", "bot_token")] = "xoxb-stale";
    fetchHandler = () => ({
      ok: true,
      body: { ok: false, error: "invalid_auth" },
    });

    const [snapshot] = await runSlackRemoteProbe();
    const authTest = snapshot.remoteChecks!.find(
      (c) => c.name === "auth_test",
    )!;
    expect(authTest.passed).toBe(false);
    expect(authTest.message).toMatch(/invalid_auth/);
  });

  test("flags workspace mismatch between stored config and live token", async () => {
    mockSecureKeys[credentialKey("slack_channel", "bot_token")] = "xoxb-fake";
    setConfig("slack", { teamId: "T_old" });
    fetchHandler = () => ({
      ok: true,
      body: { ok: true, team_id: "T_new", team: "newco", user: "apollobot" },
    });

    const [snapshot] = await runSlackRemoteProbe();
    const wsMatch = snapshot.remoteChecks!.find(
      (c) => c.name === "workspace_match",
    )!;
    expect(wsMatch.passed).toBe(false);
    expect(wsMatch.message).toContain("T_old");
    expect(wsMatch.message).toContain("T_new");
    expect(wsMatch.message).toContain("reconnect");
  });

  test("reports network failure as a failed check", async () => {
    mockSecureKeys[credentialKey("slack_channel", "bot_token")] = "xoxb-fake";
    globalThis.fetch = fetchMock(async () => {
      throw new Error("ECONNREFUSED");
    });

    const [snapshot] = await runSlackRemoteProbe();
    const authTest = snapshot.remoteChecks!.find(
      (c) => c.name === "auth_test",
    )!;
    expect(authTest.passed).toBe(false);
    expect(authTest.message).toMatch(/ECONNREFUSED/);
  });
});

/**
 * Slack can install an app with a fraction of the manifest's scopes while
 * auth.test still succeeds, leaving the first real API call to fail with
 * missing_scope. auth.test passing is therefore not evidence the install is
 * usable.
 */
describe("slack auth.test response validation", () => {
  test("reports an unexpected shape instead of trusting the field types", async () => {
    mockSecureKeys[credentialKey("slack_channel", "bot_token")] = "xoxb-fake";
    // `ok` as a string slips past a cast and makes `!data.ok` decide on a
    // truthy string rather than a boolean.
    fetchHandler = () => ({ ok: true, body: { ok: "yes" } });

    const [snapshot] = await runSlackRemoteProbe();
    const authTest = snapshot.remoteChecks!.find(
      (c) => c.name === "auth_test",
    )!;

    expect(authTest.passed).toBe(false);
    expect(authTest.message).toMatch(/unexpected response shape/i);
  });

  test("tolerates unknown fields Slack adds over time", async () => {
    mockSecureKeys[credentialKey("slack_channel", "bot_token")] = "xoxb-fake";
    fetchHandler = () => ({
      ok: true,
      body: { ok: true, team: "acme", user: "bot", some_new_field: 42 },
    });

    const [snapshot] = await runSlackRemoteProbe();
    const authTest = snapshot.remoteChecks!.find(
      (c) => c.name === "auth_test",
    )!;

    expect(authTest.passed).toBe(true);
  });
});

describe("slack scope-grant check", () => {
  const ALL_REQUIRED = [
    "app_mentions:read",
    "assistant:write",
    "channels:history",
    "channels:read",
    "chat:write",
    "groups:history",
    "groups:read",
    "im:history",
    "im:read",
    "im:write",
    "mpim:history",
    "mpim:read",
    "users:read",
  ];

  function okWithScopes(scopes: string) {
    return () => ({
      ok: true,
      body: { ok: true, team_id: "T123", team: "acme", user: "apollobot" },
      scopes,
    });
  }

  test("passes when every required scope was granted", async () => {
    mockSecureKeys[credentialKey("slack_channel", "bot_token")] = "xoxb-fake";
    fetchHandler = okWithScopes(ALL_REQUIRED.join(","));

    const [snapshot] = await runSlackRemoteProbe();
    const scopeCheck = snapshot.remoteChecks!.find(
      (c) => c.name === "scopes_granted",
    )!;

    expect(scopeCheck.passed).toBe(true);
  });

  test("ignores declinable scopes the workspace opted out of", async () => {
    mockSecureKeys[credentialKey("slack_channel", "bot_token")] = "xoxb-fake";
    // No files:read / reactions:* / channels:join — all marked optional in the
    // manifest, so declining them is a choice, not a fault.
    fetchHandler = okWithScopes(ALL_REQUIRED.join(","));

    const [snapshot] = await runSlackRemoteProbe();
    const scopeCheck = snapshot.remoteChecks!.find(
      (c) => c.name === "scopes_granted",
    )!;

    expect(scopeCheck.passed).toBe(true);
  });

  test("catches the silent drop that auth.test reports as healthy", async () => {
    mockSecureKeys[credentialKey("slack_channel", "bot_token")] = "xoxb-fake";
    // The live symptom: token came back with a couple of scopes.
    fetchHandler = okWithScopes("channels:history,chat:write");

    const [snapshot] = await runSlackRemoteProbe();
    const authTest = snapshot.remoteChecks!.find(
      (c) => c.name === "auth_test",
    )!;
    const scopeCheck = snapshot.remoteChecks!.find(
      (c) => c.name === "scopes_granted",
    )!;

    // auth.test is happy — that is exactly why this check has to exist.
    expect(authTest.passed).toBe(true);
    expect(scopeCheck.passed).toBe(false);
    expect(scopeCheck.message).toContain("assistant:write");
    expect(scopeCheck.message).not.toContain("chat:write,");
    // Recovery order matters: the update prompt gates the reinstall.
    expect(scopeCheck.message).toMatch(/update prompt/i);
    expect(scopeCheck.message).toMatch(/Reinstall to Workspace/i);
  });

  test("stays passing when Slack sends no scope header", async () => {
    mockSecureKeys[credentialKey("slack_channel", "bot_token")] = "xoxb-fake";
    fetchHandler = () => ({
      ok: true,
      body: { ok: true, team_id: "T123", team: "acme", user: "apollobot" },
    });

    const [snapshot] = await runSlackRemoteProbe();
    const scopeCheck = snapshot.remoteChecks!.find(
      (c) => c.name === "scopes_granted",
    )!;

    expect(scopeCheck.passed).toBe(true);
    expect(scopeCheck.message).toMatch(/skipped/i);
  });

  test("tolerates whitespace in the comma-separated header", async () => {
    mockSecureKeys[credentialKey("slack_channel", "bot_token")] = "xoxb-fake";
    fetchHandler = okWithScopes(` ${ALL_REQUIRED.join(" , ")} ,, `);

    const [snapshot] = await runSlackRemoteProbe();
    const scopeCheck = snapshot.remoteChecks!.find(
      (c) => c.name === "scopes_granted",
    )!;

    expect(scopeCheck.passed).toBe(true);
  });
});

describe("slack inbound delivery", () => {
  /**
   * Credential health and delivery health are different claims. Valid tokens,
   * a reachable `auth.test` and a matching workspace all hold while a socket
   * sits open and delivers nothing, so the delivery verdict must not ride on
   * any of them.
   */
  test("fails on a dead socket even while auth.test passes", async () => {
    // Both tokens, or the channel is not fully configured and "incomplete" is
    // the correct answer rather than the one under test.
    mockSecureKeys[credentialKey("slack_channel", "bot_token")] = "xoxb-fake";
    mockSecureKeys[credentialKey("slack_channel", "app_token")] = "xapp-fake";
    setConfig("slack", { teamId: "T123" });
    fetchHandler = () => ({
      ok: true,
      body: { ok: true, team_id: "T123", team: "acme", user: "apollobot" },
    });
    socketHealth = { channel: "slack", status: "disconnected" };

    const [snapshot] = await runSlackRemoteProbe();
    const authTest = (snapshot.remoteChecks ?? []).find(
      (c) => c.name === "auth_test",
    )!;
    const delivery = snapshot.localChecks.find(
      (c) => c.name === "inbound_delivery",
    )!;

    expect(authTest.passed).toBe(true);
    expect(delivery.passed).toBe(false);
    expect(delivery.indeterminate).toBeFalsy();
    expect(delivery.message).toMatch(/not reaching this assistant/i);
    // The point of declaring it operational: a configured channel whose
    // socket is dead is down, not half set up.
    expect(snapshot.setupStatus).toBe("ready");
    expect(snapshot.health).toBe("failing");
    expect(snapshot.ready).toBe(false);
  });

  test("passes on a live socket and reports the last keepalive", async () => {
    socketHealth = {
      channel: "slack",
      status: "connected",
      lastLivenessAt: Date.parse("2026-08-21T17:00:00.000Z"),
    };

    const [snapshot] = await runSlackRemoteProbe();
    const delivery = snapshot.localChecks.find(
      (c) => c.name === "inbound_delivery",
    )!;

    expect(delivery.passed).toBe(true);
    expect(delivery.message).toContain("2026-08-21T17:00:00.000Z");
  });

  test("a freshly opened socket passes before its first keepalive", async () => {
    // The first probe is a full interval after open, so requiring a keepalive
    // would report every healthy reconnect as broken.
    socketHealth = { channel: "slack", status: "connected" };

    const [snapshot] = await runSlackRemoteProbe();
    const delivery = snapshot.localChecks.find(
      (c) => c.name === "inbound_delivery",
    )!;

    expect(delivery.passed).toBe(true);
    expect(delivery.message).toMatch(/no keepalive answered yet/i);
  });

  test("an unconfigured channel is indeterminate, not broken", async () => {
    socketHealth = { channel: "slack", status: "not_configured" };

    const [snapshot] = await runSlackRemoteProbe();
    const delivery = snapshot.localChecks.find(
      (c) => c.name === "inbound_delivery",
    )!;

    expect(delivery.indeterminate).toBe(true);
    expect(delivery.passed).toBe(true);
  });

  test("an unreachable gateway is indeterminate, not an outage", async () => {
    // A gateway we cannot reach is a fact about the gateway. Rendering it as
    // "Slack is disconnected" would invent an outage.
    socketHealth = new Error("gateway socket refused");

    const [snapshot] = await runSlackRemoteProbe();
    const delivery = snapshot.localChecks.find(
      (c) => c.name === "inbound_delivery",
    )!;

    expect(delivery.indeterminate).toBe(true);
    expect(delivery.passed).toBe(true);
    expect(delivery.message).toMatch(/could not reach the gateway/i);
    // Unknown, not failing: an unreachable gateway is a fact about the
    // gateway, and the channel must be neither vouched for nor condemned.
    expect(snapshot.health).toBe("unknown");
    expect(snapshot.ready).toBe(false);
  });

  test("runs on every request rather than riding the remote-check cache", async () => {
    // Remote checks are cached for five minutes, which is far longer than a
    // socket takes to die and recover, so a cached verdict would report a
    // state the connection has already left. One service instance across both
    // reads, or the cache under test is never populated in the first place.
    const { createReadinessService } =
      await import("./channel-readiness-service.js");
    const service = createReadinessService();
    const delivery = (
      snapshots: Awaited<ReturnType<typeof service.getReadiness>>,
    ) => snapshots[0].localChecks.find((c) => c.name === "inbound_delivery")!;

    socketHealth = { channel: "slack", status: "connected" };
    expect(delivery(await service.getReadiness("slack", true)).passed).toBe(
      true,
    );

    // Same service, so the remote checks beside this one are now cached.
    socketHealth = { channel: "slack", status: "disconnected" };
    expect(delivery(await service.getReadiness("slack", true)).passed).toBe(
      false,
    );
  });
});

mock.module("../channels/gateway-channel-socket-health.js", () => ({
  readChannelSocketHealth: async () => {
    if (socketHealth instanceof Error) {
      throw socketHealth;
    }
    return socketHealth;
  },
}));

/**
 * The Telegram probe's remote check.
 *
 * Local checks establish that credentials exist. That is a different claim
 * from "messages arrive": a registration that never landed leaves every
 * credential in place and the channel dark, which is how the readiness
 * indicator went green on a channel nobody could reach.
 *
 * The classification lives in `checkTelegramWebhookHealth`, which already
 * handles error recency and the cloud-versus-self-hosted recovery text.
 * These tests pin how the probe maps its verdicts across three outcomes, not
 * two: verified pass, hard failure, and the no-evidence statuses that are
 * neither. A probe that cannot see the answer must not report a fault, and
 * must not be counted as proof either.
 */

let health: TelegramWebhookHealthResult;

async function runTelegramRemoteProbe() {
  const { createReadinessService } =
    await import("./channel-readiness-service.js");
  const service = createReadinessService();
  return service.getReadiness("telegram", true);
}

async function deliveryCheck() {
  const [snapshot] = await runTelegramRemoteProbe();
  const remote = snapshot.remoteChecks ?? [];
  const result = remote.find((c) => c.name === "webhook_delivery");
  if (!result) {
    throw new Error(
      `no webhook_delivery check ran; got: ${remote.map((c) => c.name).join(", ") || "(none)"}`,
    );
  }
  return result;
}

beforeEach(() => {
  health = { status: "healthy", detail: "ok" };
});

afterEach(() => {
  mock.restore();
});

describe("telegram remote probe (webhook delivery)", () => {
  test("passes when Telegram reports a healthy webhook", async () => {
    health = { status: "healthy", detail: "delivering" };

    expect((await deliveryCheck()).passed).toBe(true);
  });

  test("fails when no webhook is registered, carrying the recovery text", async () => {
    health = {
      status: "not_registered",
      detail: "Telegram has no webhook registered. Contact support.",
    };

    const result = await deliveryCheck();
    expect(result.passed).toBe(false);
    // The detail carries fixPath()'s managed-versus-self-hosted guidance, so
    // the probe relays it rather than substituting wording of its own.
    expect(result.message).toBe(health.detail);
  });

  test("fails when Telegram reports a recent delivery error", async () => {
    health = {
      status: "delivery_failing",
      detail: 'Telegram reported "Connection refused"',
    };

    const result = await deliveryCheck();
    expect(result.passed).toBe(false);
    expect(result.message).toBe(health.detail);
  });

  test("fails when Telegram holds a webhook this deployment did not register", async () => {
    // The case last_error_date cannot see: on a quiet channel a stale tunnel
    // address or another deployment's callback never produces a delivery
    // error, so before the URL comparison this read as healthy.
    health = {
      status: "url_mismatch",
      detail: "Telegram is registered at a different address",
      registeredUrl: "https://stale.example/webhooks/telegram",
      expectedUrl: "https://current.example/webhooks/telegram",
    };

    const result = await deliveryCheck();
    expect(result.passed).toBe(false);
    expect(result.message).toBe(health.detail);
  });

  // The three indeterminate statuses. Each must satisfy BOTH halves: no fault
  // reported (so a network blip does not paint a working channel broken), and
  // not counted as evidence (so nothing can claim delivery from a check that
  // never established it). Asserting only `passed` would let a regression that
  // drops `indeterminate` through, which is exactly the false-success this
  // contract exists to prevent.
  const indeterminateCases = [
    ["skipped", "no bot token stored"],
    ["unknown", "could not reach Telegram"],
    ["unverified", "no record of registering this webhook"],
  ] as const;

  for (const [status, detail] of indeterminateCases) {
    test(`${status} is indeterminate: no fault reported, but not proof of delivery`, async () => {
      health = { status, detail };

      const result = await deliveryCheck();
      expect(result.passed).toBe(true);
      expect(result.indeterminate).toBe(true);
    });
  }

  test("an untouched install stays not_configured rather than incomplete", async () => {
    // setupStatus separates not_configured from incomplete by asking whether
    // any check passed. Counting an indeterminate check there reported a
    // workspace with no Telegram credentials at all as half-finished, which is
    // what routes the Channels UI to the "finish setup" prompt instead of the
    // normal setup flow.
    health = { status: "skipped", detail: "no bot token stored" };

    const [snapshot] = await runTelegramRemoteProbe();
    expect(snapshot.setupStatus).toBe("not_configured");
    expect(snapshot.ready).toBe(false);
  });

  test("a verified healthy result is not marked indeterminate", async () => {
    // Sensitivity check for the cases above: if `indeterminate` were set
    // unconditionally they would pass while proving nothing.
    health = { status: "healthy", detail: "registered where we set it" };

    const result = await deliveryCheck();
    expect(result.passed).toBe(true);
    expect(result.indeterminate).toBeFalsy();
  });
});

mock.module("../telegram/webhook-health.js", () => ({
  checkTelegramWebhookHealth: async () => health,
}));

/**
 * The required-scope list in `channel-readiness-service.ts` is a third copy of
 * data owned by the Slack manifest — the web helper and the skill script hold
 * the other two. Copies drift silently, and a stale list here would either miss
 * a real gap or flag a scope the manifest stopped asking for, so pin it to the
 * canonical source rather than trusting a comment to hold the line.
 */
const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

const MANIFEST_SOURCE = readFileSync(
  join(REPO_ROOT, "skills/slack-app-setup/scripts/build-manifest.ts"),
  "utf-8",
);
const READINESS_SOURCE = readFileSync(
  join(import.meta.dir, "channel-readiness-service.ts"),
  "utf-8",
);
const WEB_HELPER_SOURCE = readFileSync(
  join(REPO_ROOT, "clients/web/src/utils/slack-manifest.ts"),
  "utf-8",
);

/** Pull the quoted strings out of the array introduced by `opener`. */
function scopeArrayAfter(source: string, opener: string): string[] {
  const start = source.indexOf(opener);
  if (start === -1) {
    throw new Error(`Not found: ${opener}`);
  }
  const from = start + opener.length;
  const end = source.indexOf("]", from);
  if (end === -1) {
    throw new Error(`Unterminated array after: ${opener}`);
  }
  return [...source.slice(from, end).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

const bot = scopeArrayAfter(MANIFEST_SOURCE, "bot: [");
const botOptional = scopeArrayAfter(MANIFEST_SOURCE, "bot_optional: [");
const required = scopeArrayAfter(
  READINESS_SOURCE,
  "const SLACK_REQUIRED_BOT_SCOPES = [",
);
const webBot = scopeArrayAfter(
  WEB_HELPER_SOURCE,
  "export const SLACK_MANIFEST_BOT_SCOPES = [",
);
const webBotOptional = scopeArrayAfter(
  WEB_HELPER_SOURCE,
  "const SLACK_MANIFEST_BOT_SCOPES_OPTIONAL = [",
);

describe("required Slack scopes stay in sync with the manifest", () => {
  test("the manifest source parses into usable scope arrays", () => {
    expect(bot.length).toBeGreaterThan(0);
    expect(botOptional.length).toBeGreaterThan(0);
    // Guards the extraction itself, and the manifest's own subset contract.
    expect(botOptional.every((scope) => bot.includes(scope))).toBe(true);
  });

  test("readiness requires exactly the non-declinable bot scopes", () => {
    const expected = bot.filter((scope) => !botOptional.includes(scope)).sort();

    expect([...required].sort()).toEqual(expected);
  });

  test("readiness never demands a scope the workspace may decline", () => {
    expect(required.filter((scope) => botOptional.includes(scope))).toEqual([]);
  });

  // The web helper is the third copy. Both mirrors are asserted to emit
  // identical manifest JSON elsewhere, but that check lives in the web package
  // and cannot see this one, so pin the scope arrays here too.
  test("the web helper requests the same bot scopes as the skill script", () => {
    expect([...webBot].sort()).toEqual([...bot].sort());
    expect([...webBotOptional].sort()).toEqual([...botOptional].sort());
  });
});
