import { beforeEach, describe, expect, mock, test } from "bun:test";
import { electronMock } from "../test-setup";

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

// Control the lockfile data returned by readLockfile. The shape mirrors the
// lockfile contract's discriminated entry union (cloud literal + flat port;
// a paired remote adds its host address).
type LockfileEntry = {
  assistantId: string;
  cloud?:
    | "local"
    | "docker"
    | "custom"
    | "cloud"
    | "baseten"
    | "apple-container";
  port?: number;
  ipAddress?: string;
};
type LockfileData = {
  assistants: LockfileEntry[];
  activeAssistant: string | null;
};
let mockLockfileData: { ok: boolean; data?: LockfileData } = {
  ok: true,
  data: { assistants: [], activeAssistant: null },
};
mock.module("@mycadet/local-mode", () => ({
  // readLockfile degrades a failed read to the empty registry.
  readLockfile: () =>
    mockLockfileData.ok
      ? mockLockfileData.data!
      : { assistants: [], activeAssistant: null },
  // The probe's URL derives from the real resolver — one reader of the
  // entry-to-address mapping.
  getGatewayUrl: (entry: LockfileEntry) => {
    if (entry.cloud === "custom") {
      const elided = entry.port === 443;
      return `https://${entry.ipAddress}${elided ? "" : `:${entry.port}`}`;
    }
    return `http://127.0.0.1:${entry.port}`;
  },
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
  mockLockfileData = {
    ok: true,
    data: { assistants: [], activeAssistant: null },
  };
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("connectivity-probe", () => {
  test("probes a local assistant's gateway over loopback", async () => {
    mockLockfileData = {
      ok: true,
      data: {
        assistants: [{ assistantId: "local-1", cloud: "local", port: 7830 }],
        activeAssistant: "local-1",
      },
    };

    await runProbe();

    expect(fetchCalls).toEqual(["http://127.0.0.1:7830/healthz"]);
    // Local probes carry no extra headers.
    expect(fetchHeaders).toEqual([undefined]);
    expect(backendReachableCalls).toEqual([true]);
  });

  test("probes a docker assistant over its loopback gateway", async () => {
    mockLockfileData = {
      ok: true,
      data: {
        assistants: [{ assistantId: "docker-1", cloud: "docker", port: 7840 }],
        activeAssistant: "docker-1",
      },
    };

    await runProbe();

    expect(fetchCalls).toEqual(["http://127.0.0.1:7840/healthz"]);
    expect(backendReachableCalls).toEqual([true]);
  });

  test("probes a paired remote over its recorded https address", async () => {
    // A `cadet connect import`-ed assistant: cloud "custom" with the host's
    // address and port. The probe follows the same recorded address every
    // other client dials.
    mockLockfileData = {
      ok: true,
      data: {
        assistants: [
          {
            assistantId: "paired-1",
            cloud: "custom",
            ipAddress: "my-assistant.ts.net",
            port: 443,
          },
        ],
        activeAssistant: "paired-1",
      },
    };

    await runProbe();

    expect(fetchCalls).toEqual(["https://my-assistant.ts.net/healthz"]);
    expect(backendReachableCalls).toEqual([true]);
  });

  test("keeps a paired remote's explicit port in the probe URL", async () => {
    mockLockfileData = {
      ok: true,
      data: {
        assistants: [
          {
            assistantId: "paired-1",
            cloud: "custom",
            ipAddress: "192.0.2.10",
            port: 8080,
          },
        ],
        activeAssistant: "paired-1",
      },
    };

    await runProbe();

    expect(fetchCalls).toEqual(["https://192.0.2.10:8080/healthz"]);
    expect(backendReachableCalls).toEqual([true]);
  });

  test("sets backend reachable=false when a paired remote is unreachable", async () => {
    fetchBehavior = "reject";
    mockLockfileData = {
      ok: true,
      data: {
        assistants: [
          {
            assistantId: "paired-1",
            cloud: "custom",
            ipAddress: "my-assistant.ts.net",
            port: 443,
          },
        ],
        activeAssistant: "paired-1",
      },
    };

    await runProbe();

    expect(fetchCalls).toEqual(["https://my-assistant.ts.net/healthz"]);
    expect(backendReachableCalls).toEqual([false]);
  });

  test("does not probe a platform-managed cloud assistant", async () => {
    // The cloud's health rides the platform's operational-status polling,
    // so the local probe neither fetches nor touches the reported state.
    mockLockfileData = {
      ok: true,
      data: {
        assistants: [{ assistantId: "cloud-1", cloud: "cloud" }],
        activeAssistant: "cloud-1",
      },
    };

    await runProbe();

    expect(fetchCalls).toEqual([]);
    expect(backendReachableCalls).toEqual([]);
  });

  test("does not probe an apple-container entry", async () => {
    // The macOS host owns that topology's surfaces.
    mockLockfileData = {
      ok: true,
      data: {
        assistants: [
          {
            assistantId: "container-1",
            cloud: "apple-container",
            port: 7850,
          },
        ],
        activeAssistant: "container-1",
      },
    };

    await runProbe();

    expect(fetchCalls).toEqual([]);
    expect(backendReachableCalls).toEqual([]);
  });

  test("does not change reachability when lockfile cannot be read", async () => {
    mockLockfileData = { ok: false };

    await runProbe();

    expect(fetchCalls).toEqual([]);
    expect(backendReachableCalls).toEqual([]);
  });

  test("does not change reachability when there is no active assistant", async () => {
    mockLockfileData = {
      ok: true,
      data: {
        assistants: [],
        activeAssistant: null,
      },
    };

    await runProbe();

    expect(fetchCalls).toEqual([]);
    expect(backendReachableCalls).toEqual([]);
  });

  test("does not change reachability when the entry is missing its port", async () => {
    // A degenerate state — we can't probe and we can't prove reachability,
    // so we leave the state unchanged rather than falsely clearing or
    // setting unreachable.
    mockLockfileData = {
      ok: true,
      data: {
        assistants: [{ assistantId: "local-1", cloud: "local" }],
        activeAssistant: "local-1",
      },
    };

    await runProbe();

    expect(fetchCalls).toEqual([]);
    expect(backendReachableCalls).toEqual([]);
  });

  test("sets backend reachable=false when the local gateway is unreachable", async () => {
    fetchBehavior = "reject";
    mockLockfileData = {
      ok: true,
      data: {
        assistants: [{ assistantId: "local-1", cloud: "local", port: 7830 }],
        activeAssistant: "local-1",
      },
    };

    await runProbe();

    expect(fetchCalls).toEqual(["http://127.0.0.1:7830/healthz"]);
    expect(backendReachableCalls).toEqual([false]);
  });

  test("switching to a cloud assistant stops probing without touching the state", async () => {
    // First probe: local assistant with a dead gateway.
    fetchBehavior = "reject";
    mockLockfileData = {
      ok: true,
      data: {
        assistants: [
          { assistantId: "local-1", cloud: "local", port: 7830 },
          { assistantId: "cloud-1", cloud: "cloud" },
        ],
        activeAssistant: "local-1",
      },
    };

    await runProbe();
    expect(backendReachableCalls).toEqual([false]);

    // Active assistant is now the cloud one: no probe, no state change.
    fetchBehavior = "ok";
    mockLockfileData = {
      ok: true,
      data: {
        assistants: [
          { assistantId: "local-1", cloud: "local", port: 7830 },
          { assistantId: "cloud-1", cloud: "cloud" },
        ],
        activeAssistant: "cloud-1",
      },
    };

    await runProbe();
    expect(backendReachableCalls).toEqual([false]);
    expect(fetchCalls).toEqual(["http://127.0.0.1:7830/healthz"]);
  });
});
