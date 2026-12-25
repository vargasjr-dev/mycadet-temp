/**
 * Tests for the gateway-first member-activation relay.
 *
 * activateMemberChannel writes the activated channel through the gateway
 * (source of truth) via `ipcCallPersistent("upsert_verified_channel", ...)`
 * first, then mirrors the activation to the assistant DB best-effort. A local
 * mirror failure is swallowed so the gateway-owned outcome stands; a gateway
 * refusal (verified:false) skips the local mirror entirely.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import { useGatewayRequests } from "../__tests__/requests-mock.js";
import { getDb, getSqlite } from "../persistence/db-connection.js";
import { contactChannels, contacts } from "../persistence/schema/contacts.js";
useWorkspaceDatabase();
const rows = () => getDb().select().from(contactChannels).all();
function failMirror() {
  getSqlite().exec(
    "CREATE TEMP TRIGGER fail_mirror BEFORE INSERT ON contact_channels BEGIN SELECT RAISE(ABORT,'mirror unavailable'); END",
  );
}
let atRelay: number;

const optionalStringSchema = z.string().nullish();

let ipcVerified = true;
let ipcThrows = false;
let createContactChannelId = "gw-ch1";
let revokeOk = true;

const gateway = useGatewayRequests();
beforeEach(() => {
  gateway.on(
    /^(create_contact|mark_channel_revoked|upsert_verified_channel)$/,
    ({ method, params }) => {
      atRelay = rows().length;
      if (ipcThrows) {
        throw new Error("gateway unavailable");
      }
      if (method === "create_contact") {
        return { contactId: "gw-c1", channelId: createContactChannelId };
      }
      if (method === "mark_channel_revoked") {
        return {
          ok: revokeOk,
          didWrite: true,
          channel: {
            id:
              optionalStringSchema.parse(params?.contactChannelId) ?? "gw-ch1",
            contactId: "gw-c1",
            type: "slack",
            address: "addr",
            status: "revoked",
            revokedReason: optionalStringSchema.parse(params?.reason) ?? null,
          },
        };
      }
      return {
        ok: true,
        verified: ipcVerified,
        channel: ipcVerified
          ? {
              id: "gw-ch1",
              contactId:
                optionalStringSchema.parse(params?.contactId) ?? "gw-c1",
              type: optionalStringSchema.parse(params?.type) ?? "telegram",
              address: optionalStringSchema.parse(params?.address) ?? "addr",
              status: "active",
              verifiedAt: 1,
              verifiedVia:
                optionalStringSchema.parse(params?.verifiedVia) ?? "invite",
            }
          : undefined,
      };
    },
  );
});

const {
  activateMemberChannel,
  blockSenderChannel,
  seedUnverifiedMemberChannel,
} = await import("./member-write-relay.js");

describe("activateMemberChannel gateway-first relay", () => {
  beforeEach(() => {
    ipcVerified = true;
    ipcThrows = false;
    getSqlite().exec(
      "DROP TRIGGER IF EXISTS fail_mirror; DELETE FROM contact_channels; DELETE FROM contacts",
    );
    getDb()
      .insert(contacts)
      .values({
        id: "target-mom",
        displayName: "Mom",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    atRelay = -1;
  });

  test("relays to the gateway before mirroring locally, threading the target contact", async () => {
    const result = await activateMemberChannel({
      sourceChannel: "telegram",
      externalUserId: "user-1",
      externalChatId: "chat-1",
      displayName: "Mom",
      contactId: "target-mom",
      verifiedVia: "invite",
    });

    expect(gateway.calls()).toEqual([
      {
        method: "upsert_verified_channel",
        params: {
          type: "telegram",
          address: "user-1",
          externalChatId: "chat-1",
          displayName: "Mom",
          username: undefined,
          verifiedVia: "invite",
          contactId: "target-mom",
          allowRevokedReactivation: true,
        },
      },
    ]);
    expect(atRelay).toBe(0);
    expect(rows()).toMatchObject([
      {
        contactId: "target-mom",
        type: "telegram",
        address: "user-1",
        externalChatId: "chat-1",
      },
    ]);
    expect(result).toMatchObject({
      status: "activated",
      memberId: rows()[0].id,
      member: { contact: { id: "target-mom" }, channel: { id: rows()[0].id } },
    });
  });

  test("fails closed and skips the local mirror when the gateway relay throws", async () => {
    ipcThrows = true;

    const result = await activateMemberChannel({
      sourceChannel: "telegram",
      externalUserId: "user-1",
      externalChatId: "chat-1",
      contactId: "target-mom",
    });

    expect(gateway.calls()).toHaveLength(1);
    // Identity-only mirror would land at the schema-default unverified status, so
    // a failed gateway write must not report success off it.
    expect(rows()).toEqual([]);
    expect(result).toEqual({ status: "refused" });
  });

  test("returns the gateway channel id when the gateway verifies but the local mirror throws", async () => {
    failMirror();

    const result = await activateMemberChannel({
      sourceChannel: "telegram",
      externalUserId: "user-1",
      externalChatId: "chat-1",
    });

    expect(gateway.calls()).toHaveLength(1);
    // Gateway activation stands: the gateway channel id is returned even though
    // the best-effort local mirror produced no row.
    expect(result).toEqual({
      status: "activated",
      memberId: "gw-ch1",
      member: null,
    });
  });

  test("refuses when the gateway throws even if the local mirror would have thrown", async () => {
    ipcThrows = true;
    failMirror();

    const result = await activateMemberChannel({
      sourceChannel: "telegram",
      externalUserId: "user-1",
      externalChatId: "chat-1",
    });

    // Fail-closed: a thrown gateway write refuses before the mirror is touched.
    expect(rows()).toEqual([]);
    expect(result).toEqual({ status: "refused" });
  });

  test("refuses the activation when the gateway denies the actor (verified:false)", async () => {
    ipcVerified = false;

    const result = await activateMemberChannel({
      sourceChannel: "telegram",
      externalUserId: "user-1",
      externalChatId: "chat-1",
      contactId: "target-mom",
    });

    expect(gateway.calls()).toHaveLength(1);
    expect(rows()).toEqual([]);
    expect(result).toEqual({ status: "refused" });
  });

  test("derives the address from externalChatId when no externalUserId is present", async () => {
    await activateMemberChannel({
      sourceChannel: "phone",
      externalChatId: "+15551234567",
    });

    expect(gateway.calls()[0]?.params).toMatchObject({
      type: "phone",
      address: "+15551234567",
      externalChatId: "+15551234567",
    });
  });
});

describe("seedUnverifiedMemberChannel gateway-first relay", () => {
  beforeEach(() => {
    ipcThrows = false;
  });

  test("relays to the gateway create_contact IPC with channelType + address + displayName", async () => {
    await seedUnverifiedMemberChannel({
      sourceChannel: "telegram",
      externalUserId: "user-1",
      displayName: "Alice",
    });

    expect(gateway.calls()).toEqual([
      {
        method: "create_contact",
        params: {
          channelType: "telegram",
          address: "user-1",
          displayName: "Alice",
        },
      },
    ]);
  });

  test("omits displayName when not supplied", async () => {
    await seedUnverifiedMemberChannel({
      sourceChannel: "slack",
      externalUserId: "U123",
    });

    expect(gateway.calls()).toHaveLength(1);
    expect(gateway.calls()[0]!.method).toBe("create_contact");
    expect(gateway.calls()[0]!.params).toEqual({
      channelType: "slack",
      address: "U123",
    });
    expect("displayName" in (gateway.calls()[0]!.params ?? {})).toBe(false);
  });

  test("swallows gateway errors (best-effort) so a deny is never blocked", async () => {
    ipcThrows = true;

    // Must not throw — the gateway owns the ACL verdict and a failed seed must
    // not fail the guardian's deny decision.
    await seedUnverifiedMemberChannel({
      sourceChannel: "telegram",
      externalUserId: "user-1",
    });

    expect(gateway.calls()).toHaveLength(1);
  });
});

describe("blockSenderChannel gateway-first relay", () => {
  beforeEach(() => {
    ipcThrows = false;
    createContactChannelId = "gw-ch1";
    revokeOk = true;
  });

  test("ensures a contact row exists, then revokes the gateway channel", async () => {
    const result = await blockSenderChannel({
      sourceChannel: "slack",
      externalUserId: "U-BLOCKED",
      displayName: "Mallory",
      reason: "introduction_block",
    });

    expect(result.revoked).toBe(true);
    expect(gateway.calls().map((c) => c.method)).toEqual([
      "create_contact",
      "mark_channel_revoked",
    ]);
    expect(gateway.calls()[0]!.params).toEqual({
      channelType: "slack",
      address: "U-BLOCKED",
      displayName: "Mallory",
    });
    expect(gateway.calls()[1]!.params).toEqual({
      contactChannelId: "gw-ch1",
      reason: "introduction_block",
    });
  });

  test("fails closed when the gateway returns no channel id", async () => {
    createContactChannelId = "";

    const result = await blockSenderChannel({
      sourceChannel: "slack",
      externalUserId: "U-BLOCKED",
    });

    expect(result.revoked).toBe(false);
    // The revoke must not be attempted against an unknown channel.
    expect(gateway.calls().map((c) => c.method)).toEqual(["create_contact"]);
  });

  test("fails closed when the gateway relay throws", async () => {
    ipcThrows = true;

    const result = await blockSenderChannel({
      sourceChannel: "slack",
      externalUserId: "U-BLOCKED",
    });

    expect(result.revoked).toBe(false);
  });

  test("fails closed when the revoke is refused", async () => {
    revokeOk = false;

    const result = await blockSenderChannel({
      sourceChannel: "slack",
      externalUserId: "U-BLOCKED",
    });

    expect(result.revoked).toBe(false);
  });
});
