import { beforeEach, describe, expect, mock, test } from "bun:test";
import { electronMock } from "../test-setup";
import type { LockfileAssistant } from "@mycadet/local-mode/contract";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// Track setBackendReachable calls so tests can assert on them.
let backendReachableCalls: boolean[] = [];
mock.module("./status", () => ({
  setBackendReachable: (reachable: boolean) => {
    backendReachableCalls.push(reachable);
  },
}));

// Track net.fetch calls so tests can assert on the probe target and headers.
let fetchCalls: string[] = [];
let fetchHeaders: (Record<string, string> | undefined)[] = [];
let fetchBehavior: "ok" | "http-error" | "reject" = "ok";
mock.module("electron", () =>
  electronMock({
    app: {
      on: () => {},
    },
    BrowserWindow: {
      getAllWindows: () => [],
    },
    net: {
      fetch: (url: string, init?: { headers?: Record<string, string> }) => {
        fetchCalls.push(url);
        fetchHeaders.push(init?.headers);
        if (fetchBehavior === "reject") {
          return Promise.reject(new Error("connection refused"));
        }
        return Promise.resolve({ ok: fetchBehavior === "ok" } as Response);
      },
    },
    powerMonitor: {
      on: () => {},
    },
  }),
);

// The mock lockfile registry the fake `findAssistant` resolves over.
let mockEntries: LockfileAssistant[] = [];
let mockActive: string | null = null;

// The real entry-to-address mapping, captured before the module is mocked
// away — one reader of the mapping, and pure over the entry.
const realLocalMode = await import("@mycadet/local-mode");

mock.module("@mycadet/local-mode", () => ({
  // The probe resolves through the consolidated findAssistant; the fake
  // runs the same bare-spelling rule (active, or the sole entry) over the
  // mock registry, and a failed read degrades to no entry at all.
  findAssistant: (): LockfileAssistant | null =>
    mockEntries.find((e) => e.assistantId === mockActive) ??
    mockEntries[0] ??
    null,
  getGatewayUrl: realLocalMode.getGatewayUrl,
}));

const { installConnectivityProbe } = await import("./connectivity-probe");

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

// installConnectivityProbe has a module-level guard (probeTimer) that prevents
// double-starting. Call it once and use the returned runProbe to trigger
// individual probe cycles with different lockfile states.
const runProbe = installConnectivityProbe();

beforeEach(() => {
  backendReachableCalls = [];
  fetchCalls = [];
  fetchHeaders = [];
  fetchBehavior = "ok";
  mockEntries = [];
  mockActive = null;
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("connectivity-probe", () => {
  test("probes a local assistant's gateway over loopback", async () => {
    mockEntries = [{ assistantId: "local-1", cloud: "local", port: 7830 }];
    mockActive = "local-1";

    await runProbe();

    expect(fetchCalls).toEqual(["http://127.0.0.1:7830/healthz"]);
    // Local probes carry no extra headers.
    expect(fetchHeaders).toEqual([undefined]);
    expect(backendReachableCalls).toEqual([true]);
  });

  test("probes a docker assistant over its loopback gateway", async () => {
    mockEntries = [{ assistantId: "docker-1", cloud: "docker", port: 7840 }];
    mockActive = "docker-1";

    await runProbe();

    expect(fetchCalls).toEqual(["http://127.0.0.1:7840/healthz"]);
    expect(backendReachableCalls).toEqual([true]);
  });

  test("probes a paired remote over its recorded https address", async () => {
    // A `cadet connect import`-ed assistant: the probe follows the same
    // recorded address every other client dials.
    mockEntries = [
      {
        assistantId: "paired-1",
        cloud: "custom",
        ipAddress: "my-assistant.ts.net",
        port: 443,
      },
    ];
    mockActive = "paired-1";

    await runProbe();

    expect(fetchCalls).toEqual(["https://my-assistant.ts.net/healthz"]);
    expect(backendReachableCalls).toEqual([true]);
  });

  test("keeps a paired remote's explicit port in the probe URL", async () => {
    mockEntries = [
      {
        assistantId: "paired-1",
        cloud: "custom",
        ipAddress: "192.0.2.10",
        port: 8080,
      },
    ];
    mockActive = "paired-1";

    await runProbe();

    expect(fetchCalls).toEqual(["https://192.0.2.10:8080/healthz"]);
    expect(backendReachableCalls).toEqual([true]);
  });

  test("sets backend reachable=false when a paired remote is unreachable", async () => {
    fetchBehavior = "reject";
    mockEntries = [
      {
        assistantId: "paired-1",
        cloud: "custom",
        ipAddress: "my-assistant.ts.net",
        port: 443,
      },
    ];
    mockActive = "paired-1";

    await runProbe();

    expect(fetchCalls).toEqual(["https://my-assistant.ts.net/healthz"]);
    expect(backendReachableCalls).toEqual([false]);
  });

  test("resolves the sole entry before an active pointer is picked", async () => {
    // findAssistant's bare spelling: no active pointer yet, one entry.
    mockEntries = [{ assistantId: "local-1", cloud: "local", port: 7830 }];
    mockActive = null;

    await runProbe();

    expect(fetchCalls).toEqual(["http://127.0.0.1:7830/healthz"]);
    expect(backendReachableCalls).toEqual([true]);
  });

  test("does not change reachability when there is no assistant at all", async () => {
    await runProbe();

    expect(fetchCalls).toEqual([]);
    expect(backendReachableCalls).toEqual([]);
  });

  test("sets backend reachable=false when the local gateway is unreachable", async () => {
    fetchBehavior = "reject";
    mockEntries = [{ assistantId: "local-1", cloud: "local", port: 7830 }];
    mockActive = "local-1";

    await runProbe();

    expect(fetchCalls).toEqual(["http://127.0.0.1:7830/healthz"]);
    expect(backendReachableCalls).toEqual([false]);
  });
});
