/**
 * The gateway-facing invite methods are IPC-only: registered on the
 * assistant IPC server by operationId, and absent from the shared HTTP
 * route set / `get_route_schema`. Relocating them out of `ROUTES` (per the
 * documented IPC-only pattern) is what structurally guarantees they can never
 * reach the gateway's HTTP IPC proxy route schema.
 */
import { describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { useMemorySecureKeys } from "../../__tests__/helpers/secure-keys.js";

useMemorySecureKeys();
// Wiring-only: the real composition (guardian-name resolution, contact
// lookups) needs a migrated DB and is unit-tested in invite-routes-http.
// A passthrough keeps this suite asserting envelope + payload retention.
mock.module("../../runtime/invite-service.js", () => ({
  composeInvitePresentation: async (params: {
    invite: Record<string, unknown>;
  }) => params.invite,
}));

import { beforeEach } from "bun:test";

import {
  findContactChannel,
  getContact,
} from "../../contacts/contact-store.js";
import { getSqlite } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { ROUTES as contactRoutes } from "../../runtime/routes/contact-routes.js";
import { INVITE_IPC_METHODS } from "./invite-ipc-routes.js";
import { handleInviteRedeemed } from "./invite-ipc-routes.js";
import { routeDefinitionsToIpcMethods } from "./route-adapter.js";

const INVITE_IPC_OPERATION_IDS = [
  "invite_redeemed",
  "invites_compose_presentation",
] as const;

// Redemption is gateway-native: the daemon must expose NO redeem IPC methods
// (the daemon redeem route relays to the gateway's `invites_redeem` instead).
const REMOVED_REDEEM_OPERATION_IDS = [
  "invites_redeem_voice",
  "invites_redeem_token",
] as const;

describe("invite IPC-only methods", () => {
  test("are reachable on the IPC surface by operationId", () => {
    for (const operationId of INVITE_IPC_OPERATION_IDS) {
      expect(typeof INVITE_IPC_METHODS[operationId]).toBe("function");
    }
  });

  test("expose no daemon-local redeem methods (redemption is gateway-native)", () => {
    for (const operationId of REMOVED_REDEEM_OPERATION_IDS) {
      expect(INVITE_IPC_METHODS[operationId]).toBeUndefined();
    }
  });

  test("are NOT in the shared contact ROUTES array", () => {
    const sharedIds = new Set(contactRoutes.map((r) => r.operationId));
    for (const operationId of INVITE_IPC_OPERATION_IDS) {
      expect(sharedIds.has(operationId)).toBe(false);
    }
  });

  test("are NOT in the gateway-facing get_route_schema", async () => {
    const ipcMethods = routeDefinitionsToIpcMethods(contactRoutes);
    const meta = ipcMethods.find((r) => r.operationId === "get_route_schema");
    expect(meta).toBeDefined();
    const schema = z
      .array(z.looseObject({ operationId: z.string() }))
      .parse(await meta!.handler({}));
    const schemaIds = new Set(schema.map((e) => e.operationId));
    for (const operationId of INVITE_IPC_OPERATION_IDS) {
      expect(schemaIds.has(operationId)).toBe(false);
    }
  });
});

// Wiring-only coverage: composition behavior itself is unit-tested against
// the real `composeInvitePresentation` in `invite-routes-http.test.ts`, and
// the gateway HTTP merge is covered in the gateway proxy suite. Asserting
// only merge-retention here keeps this file independent of the
// `invite-service` module mocks other suites install in a shared bun process.
describe("invites_compose_presentation", () => {
  test("returns an { invite } envelope preserving the one-time mint payload", async () => {
    const result = z.looseObject({ invite: jsonObjectSchema }).parse(
      await INVITE_IPC_METHODS.invites_compose_presentation({
        body: {
          contactId: "ct-1",
          invite: {
            id: "inv-1",
            sourceChannel: "phone",
            friendName: "Sam Example",
            voiceCode: "123456",
          },
        },
      }),
    );

    expect(result.invite.id).toBe("inv-1");
    expect(result.invite.voiceCode).toBe("123456");
    expect(result.invite.friendName).toBe("Sam Example");
  });

  test("rejects a payload without an invite object", async () => {
    await expect(
      Promise.resolve(
        INVITE_IPC_METHODS.invites_compose_presentation({
          body: { contactId: "ct-1" },
        }),
      ),
    ).rejects.toThrow();
  });
});

await initializeDb();

function resetTables() {
  getSqlite().run("DELETE FROM contact_channels");
  getSqlite().run("DELETE FROM contacts");
}

const OUTCOME = {
  inviteId: "inv-1",
  contactId: "contact-target-1",
  sourceChannel: "telegram",
  memberExternalUserId: "U_SENDER",
  memberExternalChatId: "chat-sender",
  displayName: "Curated Name",
  username: "sender",
  result: "redeemed",
};

describe("handleInviteRedeemed (invite_redeemed)", () => {
  beforeEach(resetTables);

  test("mirrors the local contact/channel info row from the outcome", () => {
    const result = z
      .looseObject({ ok: z.boolean() })
      .parse(handleInviteRedeemed({ body: { ...OUTCOME } }));

    expect(result.ok).toBe(true);

    const contact = getContact("contact-target-1");
    expect(contact).not.toBeNull();
    expect(contact!.displayName).toBe("Curated Name");

    const found = findContactChannel({
      channelType: "telegram",
      address: "U_SENDER",
    });
    expect(found).not.toBeNull();
    expect(found!.contact.id).toBe("contact-target-1");
    expect(found!.channel.externalChatId).toBe("chat-sender");
  });

  test("is idempotent for repeated delivery of the same outcome", () => {
    handleInviteRedeemed({ body: { ...OUTCOME } });
    handleInviteRedeemed({ body: { ...OUTCOME } });

    const contactRows = getSqlite()
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM contacts")
      .get()!;
    const channelRows = getSqlite()
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM contact_channels")
      .get()!;

    expect(contactRows.n).toBe(1);
    expect(channelRows.n).toBe(1);

    const found = findContactChannel({
      channelType: "telegram",
      address: "U_SENDER",
    });
    expect(found!.contact.id).toBe("contact-target-1");
  });

  test("rejects a malformed outcome payload", () => {
    expect(() =>
      handleInviteRedeemed({ body: { inviteId: "inv-1" } }),
    ).toThrow();
  });
});
