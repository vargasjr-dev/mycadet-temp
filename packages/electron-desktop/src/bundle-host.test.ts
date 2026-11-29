import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { LockfileAssistant } from "@mycadet/local-mode/contract";

// The provider derives its gateway URL through the real getGatewayUrl —
// one reader of the entry-to-address mapping, and pure over the entry —
// captured before the module is mocked away.
const realLocalMode = await import("@mycadet/local-mode");

// The mock lockfile registry the fake `findAssistant` resolves over.
let mockEntries: LockfileAssistant[] = [];
let mockActive: string | null = null;
let tokenResult: { ok: boolean; accessToken?: string } | Error = {
  ok: true,
  accessToken: "guardian-token",
};

mock.module("@mycadet/local-mode", () => ({
  // The provider resolves through the consolidated findAssistant; the fake
  // runs the same bare-spelling rule (active, or the sole entry) over the
  // mock registry, and a failed read degrades to no entry at all.
  findAssistant: (): LockfileAssistant | null =>
    mockEntries.find((e) => e.assistantId === mockActive) ??
    mockEntries[0] ??
    null,
  getGatewayUrl: realLocalMode.getGatewayUrl,
  getGuardianAccessToken: async (assistantId: string) =>
    tokenResult instanceof Error ? Promise.reject(tokenResult) : tokenResult,
}));

const { createBundleHostProvider } = await import("./bundle-host");

beforeEach(() => {
  mockEntries = [];
  mockActive = null;
  tokenResult = { ok: true, accessToken: "guardian-token" };
});

describe("createBundleHostProvider", () => {
  test("resolves the active local assistant's loopback gateway", () => {
    mockEntries = [{ assistantId: "local-1", cloud: "local", port: 7830 }];
    mockActive = "local-1";

    expect(createBundleHostProvider().resolveActiveGateway()).toEqual({
      assistantId: "local-1",
      baseUrl: "http://127.0.0.1:7830",
    });
  });

  test("resolves the active docker assistant's loopback gateway", () => {
    mockEntries = [{ assistantId: "docker-1", cloud: "docker", port: 7840 }];
    mockActive = "docker-1";

    expect(createBundleHostProvider().resolveActiveGateway()).toEqual({
      assistantId: "docker-1",
      baseUrl: "http://127.0.0.1:7840",
    });
  });

  test("resolves a paired remote through its recorded https address", () => {
    // A `cadet connect import`-ed assistant fronts the app the same way the
    // CLI dials it: the pairing's recorded address, not a loopback port.
    mockEntries = [
      {
        assistantId: "paired-1",
        cloud: "custom",
        ipAddress: "my-assistant.ts.net",
        port: 443,
      },
    ];
    mockActive = "paired-1";

    expect(createBundleHostProvider().resolveActiveGateway()).toEqual({
      assistantId: "paired-1",
      baseUrl: "https://my-assistant.ts.net",
    });
  });

  test("keeps a paired remote's explicit port in the gateway URL", () => {
    mockEntries = [
      {
        assistantId: "paired-1",
        cloud: "custom",
        ipAddress: "192.0.2.10",
        port: 8080,
      },
    ];
    mockActive = "paired-1";

    expect(createBundleHostProvider().resolveActiveGateway()).toEqual({
      assistantId: "paired-1",
      baseUrl: "https://192.0.2.10:8080",
    });
  });

  test("resolves the sole entry before an active pointer is picked", () => {
    // findAssistant's bare spelling: no active pointer yet, one entry.
    mockEntries = [{ assistantId: "local-1", cloud: "local", port: 7830 }];
    mockActive = null;

    expect(createBundleHostProvider().resolveActiveGateway()).toEqual({
      assistantId: "local-1",
      baseUrl: "http://127.0.0.1:7830",
    });
  });

  test("does not front when there is no assistant at all", () => {
    expect(createBundleHostProvider().resolveActiveGateway()).toBeNull();
  });

  test("acquires the guardian token for the resolved assistant", async () => {
    const provider = createBundleHostProvider();
    const token = await provider.acquireGatewayToken("local-1");
    expect(token).toBe("guardian-token");
  });

  test("a failed token mint reads as no token", async () => {
    tokenResult = { ok: false };
    const provider = createBundleHostProvider();
    const token = await provider.acquireGatewayToken("local-1");
    expect(token).toBeNull();
  });

  test("a thrown token mint reads as no token", async () => {
    tokenResult = new Error("mint failed");
    const provider = createBundleHostProvider();
    const token = await provider.acquireGatewayToken("local-1");
    expect(token).toBeNull();
  });
});
