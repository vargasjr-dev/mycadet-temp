import assert from "node:assert/strict";
/**
 * Tests for the gateway-backed invite client.
 *
 * The IPC transport is stubbed; each wrapper is exercised for wire-method +
 * param mapping, contract-schema validation of responses, malformed-response
 * rejection, and unchanged propagation of transport errors (fail-closed —
 * an `IpcCallError` keeps its gateway statusCode for the relay routes).
 */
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

describe("createInvite", () => {
  test("relays invites_create and returns the one-time payload", async () => {
    gateway.on(INVITES_IPC_METHODS.create, {
      invite: { ...inviteRow, token: "raw-tok" },
      rawToken: "raw-tok",
    });

    const result = await client.createInvite({
      contactId: "c1",
      sourceChannel: "telegram",
      note: "hi",
      maxUses: 2,
    });

    expect(gateway.calls()).toEqual([
      {
        method: INVITES_IPC_METHODS.create,
        params: {
          contactId: "c1",
          sourceChannel: "telegram",
          note: "hi",
          maxUses: 2,
        },
      },
    ]);
    expect(result).toEqual({
      invite: { ...inviteRow, token: "raw-tok" },
      rawToken: "raw-tok",
    });
  });

  test("tolerates an absent rawToken (voice invites)", async () => {
    gateway.on(INVITES_IPC_METHODS.create, {
      invite: { ...inviteRow, sourceChannel: "phone" },
    });

    const result = await client.createInvite({
      contactId: "c1",
      sourceChannel: "phone",
    });

    expect(result.rawToken).toBeUndefined();
  });

  test("rejects a malformed response", async () => {
    gateway.on(INVITES_IPC_METHODS.create, { invite: { id: "inv-1" } });

    await expect(
      client.createInvite({ contactId: "c1", sourceChannel: "telegram" }),
    ).rejects.toThrow("malformed invites_create response");
  });
});

describe("revokeInvite", () => {
  test("relays invites_revoke and returns the sanitized row", async () => {
    gateway.on(INVITES_IPC_METHODS.revoke, {
      invite: { ...inviteRow, status: "revoked" },
    });

    const invite = await client.revokeInvite("inv-1");

    expect(gateway.calls()).toEqual([
      { method: INVITES_IPC_METHODS.revoke, params: { id: "inv-1" } },
    ]);
    expect(invite).toEqual({ ...inviteRow, status: "revoked" });
  });

  test("rejects a malformed response", async () => {
    gateway.on(INVITES_IPC_METHODS.revoke, { ok: true });

    await expect(client.revokeInvite("inv-1")).rejects.toThrow(
      "malformed invites_revoke response",
    );
  });
});

describe("redeemInviteByToken", () => {
  test("relays the token branch and returns the parsed payload", async () => {
    gateway.on(INVITES_IPC_METHODS.redeem, {
      ok: true,
      invite: { ...inviteRow, status: "redeemed" },
      type: "redeemed",
    });

    const result = await client.redeemInviteByToken({
      token: "raw-tok",
      sourceChannel: "telegram",
      externalUserId: "u1",
      displayName: "Alice",
    });

    expect(gateway.calls()).toEqual([
      {
        method: INVITES_IPC_METHODS.redeem,
        params: {
          token: "raw-tok",
          sourceChannel: "telegram",
          externalUserId: "u1",
          displayName: "Alice",
        },
      },
    ]);
    expect(result.type).toBe("redeemed");
  });

  test("rejects a response with an off-contract type", async () => {
    gateway.on(INVITES_IPC_METHODS.redeem, {
      ok: true,
      invite: inviteRow,
      type: "maybe",
    });

    await expect(
      client.redeemInviteByToken({ token: "t", sourceChannel: "telegram" }),
    ).rejects.toThrow("malformed invites_redeem response");
  });
});

describe("redeemInviteByVoiceCode", () => {
  test("relays the voice branch with the assistantId passthrough", async () => {
    gateway.on(INVITES_IPC_METHODS.redeem, {
      ok: true,
      type: "already_member",
      memberId: "ct-1",
    });

    const result = await client.redeemInviteByVoiceCode({
      callerExternalUserId: "+15555550100",
      code: "123456",
      assistantId: "asst-1",
    });

    expect(gateway.calls()).toEqual([
      {
        method: INVITES_IPC_METHODS.redeem,
        params: {
          callerExternalUserId: "+15555550100",
          code: "123456",
          assistantId: "asst-1",
        },
      },
    ]);
    expect(result).toEqual({
      ok: true,
      type: "already_member",
      memberId: "ct-1",
    });
  });

  test("rejects a malformed response", async () => {
    gateway.on(INVITES_IPC_METHODS.redeem, { ok: true });

    await expect(
      client.redeemInviteByVoiceCode({
        callerExternalUserId: "+15555550100",
        code: "123456",
      }),
    ).rejects.toThrow("malformed invites_redeem response");
  });
});

describe("transport failures", () => {
  test("an IpcCallError propagates unchanged (statusCode preserved)", async () => {
    gateway.on(
      INVITES_IPC_METHODS.revoke,
      new IpcCallError("Invite not found", {
        statusCode: 404,
        errorCode: "NOT_FOUND",
      }),
    );

    try {
      await client.revokeInvite("missing");
      throw new Error("expected revokeInvite to throw");
    } catch (err) {
      assert(err instanceof IpcCallError, "Expected IpcCallError");
      expect(err.statusCode).toBe(404);
    }
  });
});
