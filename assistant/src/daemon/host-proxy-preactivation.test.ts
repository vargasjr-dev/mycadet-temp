import { beforeEach, describe, expect, test } from "bun:test";

import {
  setBroadcastOverrideForTesting,
  setHubClientsForTesting,
} from "../runtime/assistant-event-hub.js";
import { HostProxyCapability } from "../types/host-capabilities.js";
import {
  evaluateHostProxyAttachment,
  shouldAttachHostProxyForCapability,
} from "./host-proxy-preactivation.js";

// ---------------------------------------------------------------------------
// Mock the event hub — controls which clients are "connected".
// Declared before mocks so the lambda captures it by reference.
// ---------------------------------------------------------------------------

let mockClientsByCapability: Map<
  string,
  {
    clientId: string;
    capabilities: HostProxyCapability[];
    actorPrincipalId: string;
  }[]
> = new Map();

setBroadcastOverrideForTesting(() => {});
setHubClientsForTesting({
  listClientsByCapability: (cap: string) =>
    mockClientsByCapability.get(cap) ?? [],
});

function setCapableClient(
  capability: HostProxyCapability,
  connected: boolean,
  actorPrincipalId = "user-1",
): void {
  if (connected) {
    mockClientsByCapability.set(capability, [
      {
        clientId: "mock-macos-client",
        capabilities: [capability],
        actorPrincipalId,
      },
    ]);
  } else {
    mockClientsByCapability.delete(capability);
  }
}

beforeEach(() => {
  mockClientsByCapability = new Map();
});

// ---------------------------------------------------------------------------
// shouldAttachHostProxyForCapability
// ---------------------------------------------------------------------------

describe("shouldAttachHostProxyForCapability", () => {
  describe("host_cu", () => {
    test("returns true when source interface natively supports host_cu (macos)", () => {
      expect(shouldAttachHostProxyForCapability("host_cu", "macos")).toBe(true);
    });

    test("returns false when sourceInterface is undefined", () => {
      expect(shouldAttachHostProxyForCapability("host_cu", undefined)).toBe(
        false,
      );
    });

    test("returns true for web source when a capable client is connected", () => {
      setCapableClient("host_cu", true);
      expect(
        shouldAttachHostProxyForCapability("host_cu", "web", "user-1"),
      ).toBe(true);
    });

    test("returns false for web source when no capable client is connected", () => {
      setCapableClient("host_cu", false);
      expect(
        shouldAttachHostProxyForCapability("host_cu", "web", "user-1"),
      ).toBe(false);
    });

    test("returns false for ios source when no capable client is connected", () => {
      setCapableClient("host_cu", false);
      expect(
        shouldAttachHostProxyForCapability("host_cu", "ios", "user-1"),
      ).toBe(false);
    });

    test("returns true for ios source when a capable client is connected", () => {
      setCapableClient("host_cu", true);
      expect(
        shouldAttachHostProxyForCapability("host_cu", "ios", "user-1"),
      ).toBe(true);
    });

    test("returns false for web source when only a different actor is capable", () => {
      setCapableClient("host_cu", true, "user-other");
      expect(
        shouldAttachHostProxyForCapability("host_cu", "web", "user-1"),
      ).toBe(false);
    });

    test("returns false for chrome-extension source even when a capable client is connected", () => {
      setCapableClient("host_cu", true);
      expect(
        shouldAttachHostProxyForCapability("host_cu", "chrome-extension"),
      ).toBe(false);
    });
  });
});
describe("evaluateHostProxyAttachment", () => {
  test("returns denied_no_interface when sourceInterface is undefined", () => {
    expect(evaluateHostProxyAttachment("host_cu", undefined)).toEqual({
      shouldAttach: false,
      reason: "denied_no_interface",
    });
  });

  test("returns native_support for macos + host_cu", () => {
    expect(evaluateHostProxyAttachment("host_cu", "macos")).toEqual({
      shouldAttach: true,
      reason: "native_support",
    });
  });

  test("returns denied_chrome_extension for chrome-extension source even when capable clients exist", () => {
    setCapableClient("host_cu", true);
    expect(evaluateHostProxyAttachment("host_cu", "chrome-extension")).toEqual({
      shouldAttach: false,
      reason: "denied_chrome_extension",
    });
  });

  test("returns cross_client with clientCount when a capable client is connected", () => {
    setCapableClient("host_cu", true);
    expect(evaluateHostProxyAttachment("host_cu", "web", "user-1")).toEqual({
      shouldAttach: true,
      reason: "cross_client",
      clientCount: 1,
    });
  });

  test("returns denied_no_clients with clientCount 0 when no capable client is connected", () => {
    setCapableClient("host_cu", false);
    expect(evaluateHostProxyAttachment("host_cu", "web", "user-1")).toEqual({
      shouldAttach: false,
      reason: "denied_no_clients",
      clientCount: 0,
    });
  });
});
