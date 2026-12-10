/**
 * Tests for the local-actor-identity module's decidable-principal resolution.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import type { GuardianDelivery } from "@mycadet/gateway-client";

// ── Controllable IPC mock ──────────────────────────────────────────────────

type IpcHandler = (params?: Record<string, unknown>) => unknown;
const ipcHandlers = new Map<string, IpcHandler>();

mock.module("../ipc/gateway-client.js", () => ({
  ipcCall: async (method: string, params?: Record<string, unknown>) => {
    const handler = ipcHandlers.get(method);
    return handler ? handler(params) : undefined;
  },
  ipcCallPersistent: async () => undefined,
  resetPersistentClient: () => {},
}));

const httpAuthDisabled = false;
mock.module("../config/env.js", () => ({
  isHttpAuthDisabled: () => httpAuthDisabled,
}));

import { __resetGuardianDeliveryCacheForTest } from "../contacts/guardian-delivery-reader.js";
import { resolveDecidableGuardianPrincipalId } from "./local-actor-identity.js";

const METHOD = "resolve_guardian_delivery";

const cadetGuardian: GuardianDelivery = {
  channelType: "cadet",
  contactId: "contact-1",
  address: "self",
  status: "active",
  principalId: "principal-abc",
};

describe("resolveDecidableGuardianPrincipalId", () => {
  beforeEach(() => {
    __resetGuardianDeliveryCacheForTest();
    ipcHandlers.clear();
  });

  afterEach(() => {
    __resetGuardianDeliveryCacheForTest();
  });

  test("a present binding principal is returned without an anchor read", async () => {
    // No IPC handler registered: an anchor read would resolve undefined, so a
    // "binding-1" result proves the binding principal short-circuits.
    expect(await resolveDecidableGuardianPrincipalId("binding-1")).toBe(
      "binding-1",
    );
  });

  test("a null binding principal adopts the cadet anchor principal", async () => {
    ipcHandlers.set(METHOD, () => ({ guardians: [cadetGuardian] }));

    expect(await resolveDecidableGuardianPrincipalId(null)).toBe(
      "principal-abc",
    );
  });

  test("an empty-string binding principal is unresolved, never returned", async () => {
    ipcHandlers.set(METHOD, () => ({ guardians: [cadetGuardian] }));

    expect(await resolveDecidableGuardianPrincipalId("")).toBe("principal-abc");
  });

  test("unresolvable everywhere → undefined (caller fails closed)", async () => {
    expect(await resolveDecidableGuardianPrincipalId(null)).toBeUndefined();
  });
});
