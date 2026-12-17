/**
 * The gateway-facing contact identity-mirror methods are IPC-only: registered
 * on the assistant IPC server by operationId, and absent from the shared HTTP
 * route set / `get_route_schema`. They write info-only mirror state on top of
 * the `contact-store` primitives; the gateway DB stays the ACL source of truth.
 */
import type { SQLQueryBindings } from "bun:sqlite";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { eq } from "drizzle-orm";
import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import * as contactStore from "../../contacts/contact-store.js";
import * as contactsWrite from "../../contacts/contacts-write.js";
import { getDb, getSqlite } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { contactChannels } from "../../persistence/schema/contacts.js";

const {
  CONTACTS_MIRROR_IPC_METHODS,
  handleContactsMirrorUpsertChannel,
  handleContactsMirrorUpsertContact,
  handleContactsMirrorUpsertFull,
  handleContactsMirrorDeleteContact,
  handleContactsMirrorMergeContact,
  handleContactsMirrorApply,
} = await import("./contacts-mirror-ipc-routes.js");

const { ROUTES: contactRoutes } =
  await import("../../runtime/routes/contact-routes.js");
const { routeDefinitionsToIpcMethods } = await import("./route-adapter.js");

const MIRROR_OPERATION_IDS = [
  "contacts_mirror_upsert_channel",
  "contacts_mirror_upsert_contact",
  "contacts_mirror_upsert_full",
  "contacts_mirror_delete_contact",
  "contacts_mirror_merge_contact",
  "contacts_mirror_apply",
] as const;

await initializeDb();
function resetContacts(): void {
  const sqlite = getSqlite();
  sqlite.exec("DELETE FROM assistant_contact_metadata");
  sqlite.exec("DELETE FROM contact_channels");
  sqlite.exec("DELETE FROM contacts");
}

function contactExists(id: string): boolean {
  return (
    getSqlite().prepare("SELECT 1 FROM contacts WHERE id = ?").get(id) != null
  );
}

beforeEach(resetContacts);
afterEach(() => {
  mock.restore();
});
describe("mirror operation dispatch", () => {
  const upsertContactChannelCalls: unknown[] = [];
  const upsertContactCalls: unknown[] = [];
  const upsertContactMirrorFullCalls: unknown[] = [];
  const deleteContactCalls: unknown[] = [];
  const mergeContactMirrorCalls: unknown[] = [];

  const upsert = contactStore.upsertContact;
  beforeEach(() => {
    upsertContactChannelCalls.length = 0;
    upsertContactCalls.length = 0;
    upsertContactMirrorFullCalls.length = 0;
    deleteContactCalls.length = 0;
    mergeContactMirrorCalls.length = 0;
    spyOn(contactsWrite, "upsertContactChannel").mockImplementation(
      (params) => {
        upsertContactChannelCalls.push(params);
        return null;
      },
    );
    spyOn(contactStore, "upsertContact").mockImplementation((params) => {
      upsertContactCalls.push(params);
      return upsert(params);
    });
    spyOn(contactStore, "deleteContact").mockImplementation((id) => {
      deleteContactCalls.push(id);
    });
    spyOn(contactStore, "upsertContactMirrorFull").mockImplementation(
      (params) => {
        upsertContactMirrorFullCalls.push(params);
      },
    );
    spyOn(contactStore, "mergeContactMirror").mockImplementation((params) => {
      mergeContactMirrorCalls.push(params);
    });
  });
  describe("contact identity-mirror IPC-only methods", () => {
    test("are reachable on the IPC surface by operationId", () => {
      for (const operationId of MIRROR_OPERATION_IDS) {
        expect(typeof CONTACTS_MIRROR_IPC_METHODS[operationId]).toBe(
          "function",
        );
      }
    });

    test("are NOT in the shared contact ROUTES array", () => {
      const sharedIds = new Set(contactRoutes.map((r) => r.operationId));
      for (const operationId of MIRROR_OPERATION_IDS) {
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
      for (const operationId of MIRROR_OPERATION_IDS) {
        expect(schemaIds.has(operationId)).toBe(false);
      }
    });
  });

  describe("contacts_mirror_upsert_channel", () => {
    test("maps the wire body onto the info-only channel upsert primitive", () => {
      const result = handleContactsMirrorUpsertChannel({
        body: {
          contactId: "co-1",
          channelId: "ch-1",
          type: "telegram",
          address: "tg-123",
          externalChatId: "chat-9",
          displayName: "Sam",
          contactType: "assistant",
          notes: "bot provenance",
          refreshDisplayName: true,
        },
      });

      expect(result).toEqual({ ok: true });
      expect(upsertContactChannelCalls).toHaveLength(1);
      expect(upsertContactChannelCalls[0]).toEqual({
        sourceChannel: "telegram",
        externalUserId: "tg-123",
        externalChatId: "chat-9",
        displayName: "Sam",
        contactId: "co-1",
        channelId: "ch-1",
        contactType: "assistant",
        notes: "bot provenance",
        refreshDisplayName: true,
        // The mirror never seeds a persona file: a mirror-created contact keeps
        // user_file NULL (faithful replica of the gateway's raw INSERT).
        userFileOnCreate: null,
      });
    });

    test("threads channelId + refreshDisplayName through and forces userFileOnCreate null", () => {
      handleContactsMirrorUpsertChannel({
        body: {
          contactId: "co-seed",
          channelId: "gw-ch-42",
          type: "slack",
          address: "U777",
          displayName: "Renamed User",
          refreshDisplayName: true,
        },
      });

      const call = jsonObjectSchema.parse(upsertContactChannelCalls[0]);
      // Gateway-minted channel id is reused verbatim (id-alignment).
      expect(call.channelId).toBe("gw-ch-42");
      // Inbound seed refreshes the display name rather than preserving it.
      expect(call.refreshDisplayName).toBe(true);
      // Mirror-created contact keeps user_file NULL.
      expect(call.userFileOnCreate).toBe(null);
    });

    test("defaults refreshDisplayName/channelId to undefined for the invite-binding path", () => {
      handleContactsMirrorUpsertChannel({
        body: {
          contactId: "co-invite",
          type: "telegram",
          address: "tg-999",
          displayName: "Redeemer Raw Name",
        },
      });

      const call = jsonObjectSchema.parse(upsertContactChannelCalls[0]);
      // No refresh flag → the primitive preserves the curated contact name.
      expect(call.refreshDisplayName).toBeUndefined();
      expect(call.channelId).toBeUndefined();
      // userFileOnCreate is still forced null even on the invite path.
      expect(call.userFileOnCreate).toBe(null);
    });

    test("threads reassignConflictingChannels through to the primitive (seed=false, invite=true)", () => {
      handleContactsMirrorUpsertChannel({
        body: {
          contactId: "co-seed",
          type: "slack",
          address: "USEED",
          reassignConflictingChannels: false,
        },
      });
      handleContactsMirrorUpsertChannel({
        body: {
          contactId: "co-invite",
          type: "slack",
          address: "UINV",
          reassignConflictingChannels: true,
        },
      });

      const seedCall = jsonObjectSchema.parse(upsertContactChannelCalls[0]);
      const inviteCall = jsonObjectSchema.parse(upsertContactChannelCalls[1]);
      expect(seedCall.reassignConflictingChannels).toBe(false);
      expect(inviteCall.reassignConflictingChannels).toBe(true);
    });

    test("leaves reassignConflictingChannels undefined when the wire omits it (primitive defaults)", () => {
      handleContactsMirrorUpsertChannel({
        body: { contactId: "co-x", type: "slack", address: "UX" },
      });
      const call = jsonObjectSchema.parse(upsertContactChannelCalls[0]);
      expect(call.reassignConflictingChannels).toBeUndefined();
    });

    test("omits externalChatId when absent (COALESCE-preserving seed update)", () => {
      handleContactsMirrorUpsertChannel({
        body: { contactId: "co-2", type: "slack", address: "U123" },
      });

      const call = z
        .looseObject({ externalChatId: z.unknown().optional() })
        .parse(upsertContactChannelCalls[0]);
      expect(call.externalChatId).toBeUndefined();
    });

    test("rejects a body missing the channel type/address", () => {
      expect(() =>
        handleContactsMirrorUpsertChannel({ body: { address: "U123" } }),
      ).toThrow();
    });
  });

  describe("contacts_mirror_upsert_contact", () => {
    test("upserts an identity/display contact row without seeding a persona file", () => {
      const result = handleContactsMirrorUpsertContact({
        body: {
          contactId: "co-guardian",
          displayName: "Guardian",
          contactType: "human",
        },
      });

      expect(result).toEqual({ ok: true });
      expect(upsertContactCalls).toHaveLength(1);
      expect(upsertContactCalls[0]).toEqual({
        id: "co-guardian",
        displayName: "Guardian",
        contactType: "human",
        notes: undefined,
        userFile: null,
      });
    });

    test("rejects a body missing contactId/displayName", () => {
      expect(() =>
        handleContactsMirrorUpsertContact({ body: { contactId: "co-1" } }),
      ).toThrow();
    });
  });

  describe("contacts_mirror_upsert_full", () => {
    test("delegates the parsed params to the transactional full-upsert primitive", () => {
      const result = handleContactsMirrorUpsertFull({
        body: {
          contactId: "co-full",
          contactType: "assistant",
          notes: null,
          assistantMetadata: {
            species: "cadet",
            metadata: { assistantId: "a1" },
          },
          channels: [
            {
              id: "gw-ch-1",
              type: "email",
              address: "a@x.com",
              isPrimary: true,
            },
          ],
        },
      });

      expect(result).toEqual({ ok: true });
      expect(upsertContactMirrorFullCalls).toEqual([
        {
          contactId: "co-full",
          // displayName omitted → sparse update preserves the mirror's name.
          displayName: undefined,
          contactType: "assistant",
          notes: null,
          assistantMetadata: {
            species: "cadet",
            metadata: { assistantId: "a1" },
          },
          channels: [
            {
              id: "gw-ch-1",
              type: "email",
              address: "a@x.com",
              isPrimary: true,
              externalChatId: undefined,
            },
          ],
        },
      ]);
    });

    test("rejects a body missing contactId", () => {
      expect(() =>
        handleContactsMirrorUpsertFull({ body: { displayName: "X" } }),
      ).toThrow();
    });
  });

  describe("contacts_mirror_delete_contact", () => {
    test("deletes the mirror contact row by id", () => {
      const result = handleContactsMirrorDeleteContact({
        body: { contactId: "co-gone" },
      });

      expect(result).toEqual({ ok: true });
      expect(deleteContactCalls).toEqual(["co-gone"]);
    });

    test("rejects a body missing contactId", () => {
      expect(() => handleContactsMirrorDeleteContact({ body: {} })).toThrow();
    });
  });

  describe("contacts_mirror_merge_contact", () => {
    test("delegates the parsed params to the transactional merge primitive", () => {
      const result = handleContactsMirrorMergeContact({
        body: {
          keepContactId: "co-keep",
          mergeContactId: "co-merge",
          keepDisplayName: "Keeper",
          resolvedUserFile: "keeper.md",
        },
      });

      expect(result).toEqual({ ok: true });
      expect(mergeContactMirrorCalls).toEqual([
        {
          keepContactId: "co-keep",
          mergeContactId: "co-merge",
          keepDisplayName: "Keeper",
          resolvedUserFile: "keeper.md",
        },
      ]);
    });

    test("rejects a self-merge", () => {
      expect(() =>
        handleContactsMirrorMergeContact({
          body: {
            keepContactId: "co-same",
            mergeContactId: "co-same",
            keepDisplayName: "Same",
          },
        }),
      ).toThrow(/must differ/);
    });

    test("rejects a body missing keepDisplayName", () => {
      expect(() =>
        handleContactsMirrorMergeContact({
          body: { keepContactId: "co-keep", mergeContactId: "co-merge" },
        }),
      ).toThrow();
    });
  });

  describe("contacts_mirror_apply", () => {
    test("dispatches each op to its matching single-row primitive, in order", () => {
      const result = handleContactsMirrorApply({
        body: {
          ops: [
            { op: "upsert_contact", contactId: "co-1", displayName: "One" },
            {
              op: "upsert_channel",
              contactId: "co-1",
              type: "telegram",
              address: "tg-1",
              isPrimary: true,
            },
            { op: "delete_contact", contactId: "co-old" },
          ],
        },
      });

      expect(result).toEqual({ ok: true });
      // Each op reuses the exact single-row primitive semantics.
      expect(upsertContactCalls).toHaveLength(1);
      expect(upsertContactCalls[0]).toEqual({
        id: "co-1",
        displayName: "One",
        contactType: undefined,
        notes: undefined,
        userFile: null,
      });
      expect(upsertContactChannelCalls).toHaveLength(1);
      const chCall = jsonObjectSchema.parse(upsertContactChannelCalls[0]);
      expect(chCall.contactId).toBe("co-1");
      // isPrimary threads through so the guardian mirror keeps its primary flag.
      expect(chCall.isPrimary).toBe(true);
      expect(chCall.userFileOnCreate).toBe(null);
      expect(deleteContactCalls).toEqual(["co-old"]);
    });

    test("rejects an unknown op discriminator", () => {
      expect(() =>
        handleContactsMirrorApply({
          body: { ops: [{ op: "nope", contactId: "co-1" }] },
        }),
      ).toThrow();
    });

    test("rejects an empty ops array", () => {
      expect(() => handleContactsMirrorApply({ body: { ops: [] } })).toThrow();
    });
  });
});
function channelRow(id: string): {
  contact_id: string;
  is_primary: number;
  external_chat_id: string | null;
} | null {
  return (
    getSqlite()
      .prepare<
        {
          contact_id: string;
          is_primary: number;
          external_chat_id: string | null;
        },
        [string]
      >(
        "SELECT contact_id, is_primary, external_chat_id FROM contact_channels WHERE id = ?",
      )
      .get(id) ?? null
  );
}

describe("contacts_mirror_apply", () => {
  test("applies a guardian-bootstrap-shaped upsert (contact + primary channel) end to end", () => {
    const result = handleContactsMirrorApply({
      body: {
        ops: [
          {
            op: "upsert_channel",
            contactId: "guardian-co",
            channelId: "guardian-ch",
            type: "cadet",
            address: "cadet-principal-abc",
            externalChatId: "local",
            displayName: "Owner",
            isPrimary: true,
            refreshDisplayName: true,
            reassignConflictingChannels: true,
          },
        ],
      },
    });

    expect(result).toEqual({ ok: true });
    expect(contactExists("guardian-co")).toBe(true);
    const ch = channelRow("guardian-ch");
    expect(ch?.contact_id).toBe("guardian-co");
    // The guardian channel keeps its primary flag and delivery chat id.
    expect(ch?.is_primary).toBe(1);
    expect(ch?.external_chat_id).toBe("local");
  });

  test("commits a multi-op batch atomically", () => {
    handleContactsMirrorApply({
      body: {
        ops: [
          { op: "upsert_contact", contactId: "co-a", displayName: "A" },
          {
            op: "upsert_channel",
            contactId: "co-a",
            channelId: "ch-a",
            type: "telegram",
            address: "tg-a",
            displayName: "A",
          },
        ],
      },
    });

    expect(contactExists("co-a")).toBe(true);
    expect(channelRow("ch-a")?.contact_id).toBe("co-a");
  });

  test("re-auth rebind: updates an existing channel's address in place by id", () => {
    // A guardian channel already mirrored at the OLD actor address.
    const sqlite = getSqlite();
    sqlite
      .prepare(
        "INSERT INTO contacts (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run("g-co", "Owner", 1, 1);
    sqlite
      .prepare(
        "INSERT INTO contact_channels (id, contact_id, type, address, is_primary, created_at) VALUES (?, ?, ?, ?, 1, ?)",
      )
      .run("g-ch", "g-co", "cadet", "OLD-principal", 1);

    // The gateway rebinds the SAME channel id to a NEW address (re-auth). The op
    // must update row g-ch in place, not collide on its id and silently keep the
    // stale address.
    const result = handleContactsMirrorApply({
      body: {
        ops: [
          {
            op: "upsert_channel",
            contactId: "g-co",
            channelId: "g-ch",
            type: "cadet",
            address: "NEW-principal",
            externalChatId: "local",
            displayName: "Owner",
            isPrimary: true,
            refreshDisplayName: true,
            reassignConflictingChannels: true,
          },
        ],
      },
    });

    expect(result).toEqual({ ok: true });
    const row = getSqlite()
      .prepare(
        "SELECT contact_id, address, is_primary, external_chat_id FROM contact_channels WHERE id = ?",
      )
      .get("g-ch");
    expect(row).toEqual({
      contact_id: "g-co",
      address: "NEW-principal",
      is_primary: 1,
      external_chat_id: "local",
    });
    // Exactly one row — no duplicate from a collided insert, no stale sibling.
    const count = getSqlite()
      .prepare<{ n: number }, []>("SELECT COUNT(*) AS n FROM contact_channels")
      .get()!;
    expect(count.n).toBe(1);
  });

  test("re-auth rebind also works through the single-row upsert_channel handler", () => {
    const sqlite = getSqlite();
    sqlite
      .prepare(
        "INSERT INTO contacts (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run("g2-co", "Owner", 1, 1);
    sqlite
      .prepare(
        "INSERT INTO contact_channels (id, contact_id, type, address, is_primary, created_at) VALUES (?, ?, ?, ?, 1, ?)",
      )
      .run("g2-ch", "g2-co", "cadet", "OLD-2", 1);

    // The single-row handler shares the same applier/primitive as the apply op.
    handleContactsMirrorUpsertChannel({
      body: {
        contactId: "g2-co",
        channelId: "g2-ch",
        type: "cadet",
        address: "NEW-2",
        displayName: "Owner",
        isPrimary: true,
        refreshDisplayName: true,
        reassignConflictingChannels: true,
      },
    });

    const row = getSqlite()
      .prepare<
        { address: string },
        SQLQueryBindings[]
      >("SELECT address FROM contact_channels WHERE id = ?")
      .get("g2-ch")!;
    expect(row.address).toBe("NEW-2");
    const count = getSqlite()
      .prepare<{ n: number }, []>("SELECT COUNT(*) AS n FROM contact_channels")
      .get()!;
    expect(count.n).toBe(1);
  });

  test("re-auth rebind adopts a (type,address) held by another row instead of colliding on the unique index", () => {
    const sqlite = getSqlite();
    // Guardian channel at the OLD address.
    sqlite
      .prepare(
        "INSERT INTO contacts (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run("g3-co", "Owner", 1, 1);
    sqlite
      .prepare(
        "INSERT INTO contact_channels (id, contact_id, type, address, is_primary, created_at) VALUES (?, ?, ?, ?, 1, ?)",
      )
      .run("g3-ch", "g3-co", "cadet", "OLD-3", 1);
    // A DIFFERENT row (different contact) already holds (cadet, NEW-3) — the
    // address the guardian is about to rebind to. idx_contact_channels_type_address
    // would reject a naive address move.
    sqlite
      .prepare(
        "INSERT INTO contacts (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run("stale-co", "Stale", 1, 1);
    sqlite
      .prepare(
        "INSERT INTO contact_channels (id, contact_id, type, address, is_primary, created_at) VALUES (?, ?, ?, ?, 0, ?)",
      )
      .run("stale-ch", "stale-co", "cadet", "NEW-3", 1);

    // reassignConflictingChannels:true (guardian) → adopt the identity onto the
    // gateway-keyed row: remove the stale duplicate, land g3-ch on NEW-3, no throw.
    const result = handleContactsMirrorApply({
      body: {
        ops: [
          {
            op: "upsert_channel",
            contactId: "g3-co",
            channelId: "g3-ch",
            type: "cadet",
            address: "NEW-3",
            displayName: "Owner",
            isPrimary: true,
            refreshDisplayName: true,
            reassignConflictingChannels: true,
          },
        ],
      },
    });

    expect(result).toEqual({ ok: true });
    // The gateway-keyed row survived and moved to the new address.
    const g3 = getSqlite()
      .prepare(
        "SELECT contact_id, address, is_primary FROM contact_channels WHERE id = ?",
      )
      .get("g3-ch");
    expect(g3).toEqual({
      contact_id: "g3-co",
      address: "NEW-3",
      is_primary: 1,
    });
    // The stale duplicate is gone — exactly one channel row remains.
    expect(
      getSqlite()
        .prepare("SELECT 1 FROM contact_channels WHERE id = ?")
        .get("stale-ch"),
    ).toBeNull();
    const count = getSqlite()
      .prepare<{ n: number }, []>("SELECT COUNT(*) AS n FROM contact_channels")
      .get()!;
    expect(count.n).toBe(1);
  });

  test("rejects an unknown op discriminator", () => {
    expect(() =>
      handleContactsMirrorApply({
        body: { ops: [{ op: "wipe_everything", contactId: "x" }] },
      }),
    ).toThrow();
  });

  test("rejects an empty ops array", () => {
    expect(() => handleContactsMirrorApply({ body: { ops: [] } })).toThrow();
  });
});

describe("contacts_mirror_apply atomicity", () => {
  test("rolls back the ENTIRE batch when a later op throws mid-transaction", () => {
    spyOn(contactStore, "deleteContact").mockImplementation(() => {
      throw new Error("injected mid-batch failure");
    });
    expect(() =>
      handleContactsMirrorApply({
        body: {
          ops: [
            // op1: a real contact write that MUST NOT survive the rollback.
            {
              op: "upsert_contact",
              contactId: "rollback-co",
              displayName: "RB",
            },
            // op2: throws mid-transaction, aborting the whole batch.
            { op: "delete_contact", contactId: "anything" },
          ],
        },
      }),
    ).toThrow("injected mid-batch failure");

    // op1 rolled back: no partial mirror.
    expect(contactExists("rollback-co")).toBe(false);
  });
});

function seedContact(
  id: string,
  opts: {
    displayName?: string;
    notes?: string | null;
    userFile?: string | null;
    contactType?: string;
  } = {},
): void {
  getSqlite()
    .prepare(
      "INSERT INTO contacts (id, display_name, notes, user_file, contact_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      id,
      opts.displayName ?? `name-${id}`,
      opts.notes ?? null,
      opts.userFile ?? null,
      opts.contactType ?? "human",
      100,
      100,
    );
}

describe("contacts_mirror_merge_contact", () => {
  function seedChannel(
    id: string,
    contactId: string,
    opts: { type?: string; address?: string } = {},
  ): void {
    getSqlite()
      .prepare(
        "INSERT INTO contact_channels (id, contact_id, type, address, is_primary, created_at) VALUES (?, ?, ?, ?, 0, ?)",
      )
      .run(
        id,
        contactId,
        opts.type ?? "slack",
        opts.address ?? `addr-${id}`,
        100,
      );
  }

  type StoredContactFields = {
    display_name: string;
    notes: string | null;
    user_file: string | null;
  };

  function contactRow(id: string): StoredContactFields | null {
    return (
      getSqlite()
        .prepare<
          StoredContactFields,
          [string]
        >("SELECT display_name, notes, user_file FROM contacts WHERE id = ?")
        .get(id) ?? null
    );
  }

  function channelOwner(id: string): string | null {
    const row = getDb()
      .select({ contactId: contactChannels.contactId })
      .from(contactChannels)
      .where(eq(contactChannels.id, id))
      .get();
    return row?.contactId ?? null;
  }

  function merge(overrides: Record<string, unknown> = {}): unknown {
    return handleContactsMirrorMergeContact({
      body: {
        keepContactId: "co-keep",
        mergeContactId: "co-merge",
        keepDisplayName: "name-co-keep",
        ...overrides,
      },
    });
  }

  test("concats donor notes onto the survivor with \\n and deletes the donor", () => {
    seedContact("co-keep", { notes: "keep notes" });
    seedContact("co-merge", { notes: "merge notes" });

    expect(merge()).toEqual({ ok: true });
    // Byte-identical concat rule: [keep, merge].filter(Boolean).join("\n").
    expect(contactRow("co-keep")?.notes).toBe("keep notes\nmerge notes");
    expect(contactRow("co-merge")).toBeNull();
  });

  test("null-notes concat: falsy sides are dropped; both empty → null", () => {
    seedContact("co-keep", { notes: null });
    seedContact("co-merge", { notes: "only donor" });
    merge();
    expect(contactRow("co-keep")?.notes).toBe("only donor");

    seedContact("co-merge2", { notes: null });
    merge({ mergeContactId: "co-merge2" });
    expect(contactRow("co-keep")?.notes).toBe("only donor");

    getSqlite()
      .prepare("UPDATE contacts SET notes = NULL WHERE id = ?")
      .run("co-keep");
    seedContact("co-merge3", { notes: null });
    merge({ mergeContactId: "co-merge3" });
    expect(contactRow("co-keep")?.notes).toBeNull();
  });

  test("never clobbers the survivor's display name or user_file", () => {
    seedContact("co-keep", {
      displayName: "Curated Name",
      userFile: "curated.md",
    });
    seedContact("co-merge", { notes: "n" });

    merge({ keepDisplayName: "Gateway Name", resolvedUserFile: "gateway.md" });

    const row = contactRow("co-keep");
    expect(row?.display_name).toBe("Curated Name");
    expect(row?.user_file).toBe("curated.md");
  });

  test("reparents donor channels, skipping (type, address NOCASE) duplicates", () => {
    seedContact("co-keep");
    seedContact("co-merge");
    seedChannel("ch-keep", "co-keep", { type: "email", address: "A@x.com" });
    // Duplicate by logical key (case-insensitive address) — must NOT move.
    seedChannel("ch-dup", "co-merge", { type: "email", address: "a@X.com" });
    // Unique — must move to the survivor.
    seedChannel("ch-move", "co-merge", { type: "slack", address: "U123" });

    merge();

    expect(channelOwner("ch-move")).toBe("co-keep");
    expect(channelOwner("ch-keep")).toBe("co-keep");
    // The duplicate stayed on the donor and was cascade-deleted with it.
    expect(channelOwner("ch-dup")).toBeNull();
  });

  test("dual-write gap: inserts a missing survivor with combined notes and the resolved user_file", () => {
    seedContact("co-merge", { notes: "donor notes" });
    seedChannel("ch-1", "co-merge");

    merge({ keepDisplayName: "Keeper", resolvedUserFile: "keeper.md" });

    const row = contactRow("co-keep");
    expect(row).toEqual({
      display_name: "Keeper",
      notes: "donor notes",
      user_file: "keeper.md",
    });
    expect(channelOwner("ch-1")).toBe("co-keep");
    expect(contactRow("co-merge")).toBeNull();
  });

  test("dual-write gap without resolvedUserFile: survivor INSERT proceeds with null user_file", () => {
    seedContact("co-merge", { notes: "donor notes" });
    seedChannel("ch-1", "co-merge");

    // Gateway degrades resolvedUserFile to undefined when slug resolution
    // fails — the merge must still apply, with a null user_file.
    expect(merge({ keepDisplayName: "Keeper" })).toEqual({ ok: true });

    const row = contactRow("co-keep");
    expect(row).toEqual({
      display_name: "Keeper",
      notes: "donor notes",
      user_file: null,
    });
    expect(channelOwner("ch-1")).toBe("co-keep");
    expect(contactRow("co-merge")).toBeNull();
  });

  test("idempotent retry: donor already gone is a no-op success", () => {
    seedContact("co-keep", { notes: "keep notes" });
    seedContact("co-merge", { notes: "merge notes" });

    merge();
    expect(merge()).toEqual({ ok: true });
    // No double-concat, no survivor re-insert.
    expect(contactRow("co-keep")?.notes).toBe("keep notes\nmerge notes");
  });

  test("rolls back the WHOLE merge when a late step fails mid-transaction", () => {
    seedContact("co-keep", { notes: "keep notes" });
    seedContact("co-merge", { notes: "merge notes" });
    seedChannel("ch-1", "co-merge");

    // Induce a failure at the LAST step (donor delete) so the earlier notes
    // update + channel reparent must roll back.
    const sqlite = getSqlite();
    sqlite.exec(
      "CREATE TRIGGER fail_donor_delete BEFORE DELETE ON contacts WHEN OLD.id = 'co-merge' BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END",
    );
    try {
      expect(() => merge()).toThrow(/injected delete failure/);
    } finally {
      sqlite.exec("DROP TRIGGER fail_donor_delete");
    }

    // Nothing applied: no partial mirror merge.
    expect(contactRow("co-keep")?.notes).toBe("keep notes");
    expect(channelOwner("ch-1")).toBe("co-merge");
    expect(contactRow("co-merge")?.notes).toBe("merge notes");
  });
});
describe("contacts_mirror_upsert_full", () => {
  function seedChannel(
    id: string,
    contactId: string,
    opts: {
      type?: string;
      address?: string;
      isPrimary?: number;
      externalChatId?: string | null;
    } = {},
  ): void {
    getSqlite()
      .prepare(
        "INSERT INTO contact_channels (id, contact_id, type, address, is_primary, external_chat_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        contactId,
        opts.type ?? "slack",
        opts.address ?? `addr-${id}`,
        opts.isPrimary ?? 0,
        opts.externalChatId ?? null,
        100,
      );
  }

  type ContactRow = {
    display_name: string;
    notes: string | null;
    user_file: string | null;
    contact_type: string;
  };

  function contactRow(id: string): ContactRow | null {
    return (
      getSqlite()
        .prepare<
          ContactRow,
          [string]
        >("SELECT display_name, notes, user_file, contact_type FROM contacts WHERE id = ?")
        .get(id) ?? null
    );
  }

  type ChannelRow = {
    id: string;
    contact_id: string;
    is_primary: number;
    external_chat_id: string | null;
  };

  function channelByAddress(type: string, address: string): ChannelRow | null {
    return (
      getSqlite()
        .prepare<
          ChannelRow,
          [string, string]
        >("SELECT id, contact_id, is_primary, external_chat_id FROM contact_channels WHERE type = ? AND address = ? COLLATE NOCASE")
        .get(type, address) ?? null
    );
  }

  function metadataRow(
    contactId: string,
  ): { species: string; metadata: string | null } | null {
    return (
      getSqlite()
        .prepare<
          { species: string; metadata: string | null },
          [string]
        >("SELECT species, metadata FROM assistant_contact_metadata WHERE contact_id = ?")
        .get(contactId) ?? null
    );
  }

  function upsertFull(body: Record<string, unknown>): unknown {
    return handleContactsMirrorUpsertFull({ body });
  }

  test("sparse update touches only provided fields — omitted ones preserved", () => {
    seedContact("co-1", {
      displayName: "Curated Name",
      notes: "old notes",
      userFile: "curated.md",
      contactType: "assistant",
    });

    expect(upsertFull({ contactId: "co-1", notes: "new notes" })).toEqual({
      ok: true,
    });

    expect(contactRow("co-1")).toEqual({
      display_name: "Curated Name",
      notes: "new notes",
      user_file: "curated.md",
      contact_type: "assistant",
    });
  });

  test("displayName-only update preserves notes and never rewrites user_file", () => {
    seedContact("co-1", { notes: "keep me", userFile: "keep.md" });

    upsertFull({ contactId: "co-1", displayName: "Renamed" });

    const row = contactRow("co-1");
    expect(row?.display_name).toBe("Renamed");
    expect(row?.notes).toBe("keep me");
    expect(row?.user_file).toBe("keep.md");
  });

  test("explicit null notes clears them (null ≠ omitted)", () => {
    seedContact("co-1", { notes: "to be cleared" });
    upsertFull({ contactId: "co-1", notes: null });
    expect(contactRow("co-1")?.notes).toBeNull();
  });

  // ── Create path (slug-resolved user_file) ─────────────────────────────

  test("create inserts the full row with a generated user_file slug", () => {
    upsertFull({
      contactId: "co-new",
      displayName: "Alice Smith",
      notes: "n",
    });

    expect(contactRow("co-new")).toEqual({
      display_name: "Alice Smith",
      notes: "n",
      user_file: "alice-smith.md",
      contact_type: "human",
    });
  });

  test("create slug is collision-suffixed against existing user_files", () => {
    seedContact("co-a", { userFile: "alice-smith.md" });
    upsertFull({ contactId: "co-new", displayName: "Alice Smith" });
    expect(contactRow("co-new")?.user_file).toBe("alice-smith-2.md");
  });

  test("create display name falls back to first channel address, then 'Unknown'", () => {
    upsertFull({
      contactId: "co-ch",
      channels: [{ type: "email", address: "a@example.com" }],
    });
    expect(contactRow("co-ch")?.display_name).toBe("a@example.com");

    upsertFull({ contactId: "co-bare" });
    expect(contactRow("co-bare")?.display_name).toBe("Unknown");
  });

  // ── assistant_contact_metadata upsert ─────────────────────────────────

  test("metadata upsert: insert then conflict-update, assistant contactType only", () => {
    const gatewayUrl = "https://gateway.example";
    const initial = { assistantId: "a1", gatewayUrl };
    const updated = { assistantId: "a2", gatewayUrl };
    upsertFull({
      contactId: "co-bot",
      displayName: "Bot",
      contactType: "assistant",
      assistantMetadata: { species: "cadet", metadata: initial },
    });
    expect(metadataRow("co-bot")).toEqual({
      species: "cadet",
      metadata: JSON.stringify(initial),
    });

    // Second call updates in place (ON CONFLICT DO UPDATE).
    upsertFull({
      contactId: "co-bot",
      contactType: "assistant",
      assistantMetadata: { species: "cadet", metadata: updated },
    });
    expect(metadataRow("co-bot")).toEqual({
      species: "cadet",
      metadata: JSON.stringify(updated),
    });
    expect(contactStore.getAssistantContactMetadata("co-bot")).toEqual({
      contactId: "co-bot",
      species: "cadet",
      metadata: updated,
    });
  });

  test("metadata is gated on contactType 'assistant' — ignored otherwise", () => {
    upsertFull({
      contactId: "co-human",
      displayName: "Human",
      contactType: "human",
      assistantMetadata: { species: "cadet" },
    });
    expect(metadataRow("co-human")).toBeNull();

    // Omitted contactType is not "assistant" either.
    upsertFull({
      contactId: "co-omit",
      displayName: "Omit",
      assistantMetadata: { species: "cadet" },
    });
    expect(metadataRow("co-omit")).toBeNull();
  });

  test("null metadata blob is stored as SQL NULL", () => {
    upsertFull({
      contactId: "co-bot",
      displayName: "Bot",
      contactType: "assistant",
      assistantMetadata: { species: "openclaw", metadata: null },
    });
    expect(metadataRow("co-bot")).toEqual({
      species: "openclaw",
      metadata: null,
    });
  });

  // ── Channel sync ──────────────────────────────────────────────────────

  test("new channel adopts the gateway-minted id; without one a uuid is minted", () => {
    seedContact("co-1");

    upsertFull({
      contactId: "co-1",
      channels: [
        {
          id: "gw-ch-1",
          type: "email",
          address: "adopt@example.com",
          isPrimary: true,
        },
        { type: "email", address: "minted@example.com" },
      ],
    });

    const adopted = channelByAddress("email", "adopt@example.com");
    expect(adopted?.id).toBe("gw-ch-1");
    expect(adopted?.is_primary).toBe(1);

    const minted = channelByAddress("email", "minted@example.com");
    expect(minted?.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(minted?.is_primary).toBe(0);
  });

  test("conflict-skip: an address owned by another contact is never stolen", () => {
    seedContact("co-1");
    seedContact("co-other");
    seedChannel("ch-other", "co-other", {
      type: "email",
      address: "TAKEN@example.com",
    });

    // Case-insensitive match — the mirror must skip, not reassign or dupe.
    upsertFull({
      contactId: "co-1",
      channels: [{ id: "gw-new", type: "email", address: "taken@example.com" }],
    });

    const row = channelByAddress("email", "taken@example.com");
    expect(row?.id).toBe("ch-other");
    expect(row?.contact_id).toBe("co-other");
  });

  test("existing channel: external_chat_id is omit-to-preserve, explicit null clears", () => {
    seedContact("co-1");
    seedChannel("ch-1", "co-1", {
      type: "telegram",
      address: "tg-1",
      externalChatId: "chat-9",
    });

    // Omitted → preserved.
    upsertFull({
      contactId: "co-1",
      channels: [{ type: "telegram", address: "tg-1" }],
    });
    expect(channelByAddress("telegram", "tg-1")?.external_chat_id).toBe(
      "chat-9",
    );

    // Provided → overwritten.
    upsertFull({
      contactId: "co-1",
      channels: [
        { type: "telegram", address: "tg-1", externalChatId: "chat-10" },
      ],
    });
    expect(channelByAddress("telegram", "tg-1")?.external_chat_id).toBe(
      "chat-10",
    );

    // Explicit null → cleared.
    upsertFull({
      contactId: "co-1",
      channels: [{ type: "telegram", address: "tg-1", externalChatId: null }],
    });
    expect(channelByAddress("telegram", "tg-1")?.external_chat_id).toBeNull();
  });

  test("existing channel: is_primary is never rewritten (raw dual-write parity)", () => {
    seedContact("co-1");
    seedChannel("ch-1", "co-1", {
      type: "email",
      address: "p@example.com",
      isPrimary: 1,
    });

    upsertFull({
      contactId: "co-1",
      channels: [{ type: "email", address: "p@example.com", isPrimary: false }],
    });

    expect(channelByAddress("email", "p@example.com")?.is_primary).toBe(1);
  });

  // ── Validation + atomicity ────────────────────────────────────────────

  test("rejects a body missing contactId", () => {
    expect(() => upsertFull({ displayName: "No Id" })).toThrow();
  });

  test("rolls back the WHOLE upsert when a late channel step fails", () => {
    seedContact("co-1", { displayName: "Before" });
    seedContact("co-other");
    // A row already holding the gateway id under a DIFFERENT (type, address):
    // the INSERT collides on the primary key and must abort the transaction.
    seedChannel("gw-dup", "co-other", { type: "slack", address: "elsewhere" });

    expect(() =>
      upsertFull({
        contactId: "co-1",
        displayName: "After",
        channels: [
          { id: "gw-dup", type: "email", address: "fresh@example.com" },
        ],
      }),
    ).toThrow();

    // Nothing applied — the contact rename rolled back with the channel.
    expect(contactRow("co-1")?.display_name).toBe("Before");
    expect(channelByAddress("email", "fresh@example.com")).toBeNull();
  });
});
