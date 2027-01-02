import assert from "node:assert/strict";
import { describe, expect, test } from "bun:test";

import { INVITES_IPC_METHODS } from "@mycadet/gateway-client";
import { IpcCallError } from "@mycadet/gateway-client/ipc-client";

import { useGatewayRequests } from "../__tests__/requests-mock.js";

const gateway = useGatewayRequests();

const client = await import("./gateway-invites.js");

const inviteRow = {
  id: "inv-1",
  sourceChannel: "telegram",
  status: "active",
  maxUses: 1,
  useCount: 0,
};

describe("listInvites", () => {
  test("relays invites_list with only the provided filters", async () => {
    gateway.on(INVITES_IPC_METHODS.list, { invites: [inviteRow] });

    const invites = await client.listInvites({
      sourceChannel: "telegram",
      status: "active",
    });

    expect(gateway.calls()).toEqual([
      {
        method: INVITES_IPC_METHODS.list,
        params: { sourceChannel: "telegram", status: "active" },
      },
    ]);
    expect(invites).toEqual([inviteRow]);
  });

  test("sends empty params when no filters are given", async () => {
    gateway.on(INVITES_IPC_METHODS.list, { invites: [] });

    await client.listInvites();

    expect(gateway.calls()).toEqual([
      { method: INVITES_IPC_METHODS.list, params: {} },
    ]);
  });

  test("rejects a malformed response", async () => {
    gateway.on(INVITES_IPC_METHODS.list, {
      invites: [{ sourceChannel: "telegram" }],
    });

    await expect(client.listInvites()).rejects.toThrow(
      "malformed invites_list response",
    );
  });
});

describe("transport failures", () => {
  test("an IpcCallError propagates unchanged (statusCode preserved)", async () => {
    gateway.on(
      INVITES_IPC_METHODS.list,
      new IpcCallError("Gateway unavailable", {
        statusCode: 503,
        errorCode: "SERVICE_UNAVAILABLE",
      }),
    );

    try {
      await client.listInvites();
      throw new Error("expected listInvites to throw");
    } catch (err) {
      assert(err instanceof IpcCallError, "Expected IpcCallError");
      expect(err.statusCode).toBe(503);
    }
  });
});
