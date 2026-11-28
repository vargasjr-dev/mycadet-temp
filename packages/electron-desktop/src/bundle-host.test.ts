import { beforeEach, describe, expect, mock, test } from "bun:test";

// The provider derives its gateway URL through the real getGatewayUrl —
// one reader of the entry-to-address mapping — captured before the lockfile
// module is mocked away.
const realLocalMode = await import("@mycadet/local-mode");

type LockfileEntry = {
  assistantId: string;
  name?: string;
  cloud?:
    | "local"
    | "docker"
    | "custom"
    | "cloud"
    | "baseten"
    | "apple-container";
  port?: number;
  ipAddress?: string;
  sandboxUrl?: string;
};
type LockfileData = {
  assistants: LockfileEntry[];
  activeAssistant: string | null;
};
let mockLockfileData: LockfileData = {
  assistants: [],
  activeAssistant: null,
};
let tokenResult: { ok: boolean; accessToken?: string } | Error = {
  ok: true,
  accessToken: "guardian-token",
};
mock.module("@mycadet/local-mode", () => ({
  readLockfile: () => mockLockfileData,
  getGatewayUrl: realLocalMode.getGatewayUrl,
  getGuardianAccessToken: async (assistantId: string) =>
    tokenResult instanceof Error ? Promise.reject(tokenResult) : tokenResult,
}));

const { createBundleHostProvider } = await import("./bundle-host");

beforeEach(() => {
  mockLockfileData = { assistants: [], activeAssistant: null };
  tokenResult = { ok: true, accessToken: "guardian-token" };
});

describe("createBundleHostProvider", () => {
  test("resolves the active local assistant's loopback gateway", () => {
    mockLockfileData = {
      assistants: [{ assistantId: "local-1", cloud: "local", port: 7830 }],
      activeAssistant: "local-1",
    };

    expect(createBundleHostProvider().resolveActiveGateway()).toEqual({
      assistantId: "local-1",
      baseUrl: "http://127.0.0.1:7830",
    });
  });

  test("resolves the active docker assistant's loopback gateway", () => {
    mockLockfileData = {
      assistants: [{ assistantId: "docker-1", cloud: "docker", port: 7840 }],
      activeAssistant: "docker-1",
    };

    expect(createBundleHostProvider().resolveActiveGateway()).toEqual({
      assistantId: "docker-1",
      baseUrl: "http://127.0.0.1:7840",
    });
  });

  test("resolves a paired remote through its recorded https address", () => {
    // A `cadet connect import`-ed assistant fronts the app the same way the
    // CLI dials it: the pairing's recorded address, not a loopback port.
    mockLockfileData = {
      assistants: [
        {
          assistantId: "paired-1",
          cloud: "custom",
          ipAddress: "my-assistant.ts.net",
          port: 443,
        },
      ],
      activeAssistant: "paired-1",
    };

    expect(createBundleHostProvider().resolveActiveGateway()).toEqual({
      assistantId: "paired-1",
      baseUrl: "https://my-assistant.ts.net",
    });
  });

  test("keeps a paired remote's explicit port in the gateway URL", () => {
    mockLockfileData = {
      assistants: [
        {
          assistantId: "paired-1",
          cloud: "custom",
          ipAddress: "192.0.2.10",
          port: 8080,
        },
      ],
      activeAssistant: "paired-1",
    };

    expect(createBundleHostProvider().resolveActiveGateway()).toEqual({
      assistantId: "paired-1",
      baseUrl: "https://192.0.2.10:8080",
    });
  });

  test("does not front a platform-managed cloud assistant", () => {
    mockLockfileData = {
      assistants: [{ assistantId: "cloud-1", cloud: "cloud" }],
      activeAssistant: "cloud-1",
    };

    expect(createBundleHostProvider().resolveActiveGateway()).toBeNull();
  });

  test("does not front a baseten assistant", () => {
    mockLockfileData = {
      assistants: [
        {
          assistantId: "baseten-1",
          cloud: "baseten",
          sandboxUrl: "https://sandbox.example",
          port: 9000,
        },
      ],
      activeAssistant: "baseten-1",
    };

    expect(createBundleHostProvider().resolveActiveGateway()).toBeNull();
  });

  test("does not front an apple-container entry", () => {
    // The macOS host owns that topology's surfaces.
    mockLockfileData = {
      assistants: [
        {
          assistantId: "container-1",
          cloud: "apple-container",
          port: 7850,
        },
      ],
      activeAssistant: "container-1",
    };

    expect(createBundleHostProvider().resolveActiveGateway()).toBeNull();
  });

  test("does not front an entry without a recorded port", () => {
    mockLockfileData = {
      assistants: [{ assistantId: "local-1", cloud: "local" }],
      activeAssistant: "local-1",
    };

    expect(createBundleHostProvider().resolveActiveGateway()).toBeNull();
  });

  test("does not front when there is no active assistant", () => {
    mockLockfileData = {
      assistants: [{ assistantId: "local-1", cloud: "local", port: 7830 }],
      activeAssistant: null,
    };

    expect(createBundleHostProvider().resolveActiveGateway()).toBeNull();
  });

  test("does not front an active id that names no entry", () => {
    mockLockfileData = {
      assistants: [{ assistantId: "local-1", cloud: "local", port: 7830 }],
      activeAssistant: "ghost",
    };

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
