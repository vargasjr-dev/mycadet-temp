/**
 * Interaction telemetry (interactionCount/lastInteraction/lastSeenAt) is
 * gateway-owned: reads source it from the stamped trust verdict and the gateway
 * rich-read relay, and the assistant DB no longer carries the columns. These
 * tests assert the daemon-native read paths (getContact / searchContacts /
 * findContactInfoById) surface no telemetry.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { mock } from "bun:test";

import type { GuardianDelivery } from "@mycadet/gateway-client";

import { createGuardianBinding } from "../__tests__/helpers/create-guardian-binding.js";
import { getSqlite } from "../persistence/db-connection.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { healGuardianBindingDrift } from "../runtime/guardian-cadet-migration.js";
import {
  findContactInfoById,
  getContact,
  searchContacts,
} from "./contact-store.js";
import { findContactByAddress } from "./contact-store.js";

await initializeDb();

function resetContactTables(): void {
  const sqlite = getSqlite();
  sqlite.run("DELETE FROM contact_channels");
  sqlite.run("DELETE FROM contacts");
}

function insertContact(id: string, displayName: string): void {
  const now = Date.now();
  getSqlite().run(
    "INSERT INTO contacts (id, display_name, contact_type, user_file, created_at, updated_at) VALUES (?, ?, 'human', ?, ?, ?)",
    [id, displayName, `${id}.md`, now, now],
  );
}

function insertChannel(params: {
  id: string;
  contactId: string;
  type: string;
  address: string;
}): void {
  const now = Date.now();
  getSqlite().run(
    "INSERT INTO contact_channels (id, contact_id, type, address, is_primary, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
    [params.id, params.contactId, params.type, params.address, now, now],
  );
}

const TELEMETRY_KEYS = ["interactionCount", "lastInteraction", "lastSeenAt"];

describe("contact-store surfaces no interaction telemetry", () => {
  beforeEach(() => {
    resetContactTables();
  });

  test("getContact returns no telemetry fields on the contact or its channels", () => {
    insertContact("ct_1", "Alice");
    insertChannel({
      id: "ch_a",
      contactId: "ct_1",
      type: "phone",
      address: "+15550100",
    });

    const contact = getContact("ct_1");
    expect(contact).not.toBeNull();
    for (const key of TELEMETRY_KEYS) {
      expect(key in contact!).toBe(false);
    }
    const phone = contact!.channels.find((c) => c.type === "phone")!;
    for (const key of TELEMETRY_KEYS) {
      expect(key in phone).toBe(false);
    }
  });

  test("findContactInfoById returns the notes-only INFO shape (telemetry is gateway-owned)", () => {
    insertContact("ct_2", "Bob");
    insertChannel({
      id: "ch_c",
      contactId: "ct_2",
      type: "phone",
      address: "+15550200",
    });

    const info = findContactInfoById("ct_2");
    expect(info).not.toBeNull();
    expect(Object.keys(info!)).toEqual(["notes"]);
    expect(info!.notes).toBeNull();
  });

  test("filtered searchContacts carries no telemetry fields", () => {
    insertContact("ct_4", "Dana");
    insertChannel({
      id: "ch_e",
      contactId: "ct_4",
      type: "phone",
      address: "+15550400",
    });

    const results = searchContacts({ query: "Dana", limit: 10 });
    expect(results).toHaveLength(1);
    for (const key of TELEMETRY_KEYS) {
      expect(key in results[0]).toBe(false);
      expect(key in results[0].channels[0]).toBe(false);
    }
  });
});

let mockGuardians: GuardianDelivery[] | null = [];

await initializeDb();

function resetTables(): void {
  const db = getDb();
  db.run("DELETE FROM contact_channels");
  db.run("DELETE FROM contacts");
}

/**
 * Gateway delivery for the cadet guardian. `principalId` is the gateway-owned
 * binding principal; `address` is the local channel address the heal resolves
 * its write target by (defaults to the principal for same-principal bindings).
 */
function gatewayGuardian(
  principalId: string,
  address: string = principalId,
): GuardianDelivery {
  return {
    channelType: "cadet",
    contactId: "guardian-contact",
    principalId,
    address,
    status: "active",
  };
}

/** Read the local cadet guardian channel/contact by its channel address. */
function localCadetGuardian(address: string) {
  const contact = findContactByAddress("cadet", address);
  const channel = contact?.channels.find((c) => c.type === "cadet");
  return contact && channel ? { contact, channel } : null;
}

describe("healGuardianBindingDrift", () => {
  beforeEach(() => {
    resetTables();
    mockGuardians = [];
  });

  test("heals drift when both principals have cadet-principal- prefix", async () => {
    // Simulate DB reset: new guardian binding with a different UUID
    createGuardianBinding({
      channel: "cadet",
      guardianExternalUserId: "cadet-principal-new-uuid",
      guardianDeliveryChatId: "local",
      guardianPrincipalId: "cadet-principal-new-uuid",
      verifiedVia: "startup-migration",
    });
    mockGuardians = [gatewayGuardian("cadet-principal-new-uuid")];

    // Client arrives with the old JWT principal
    const healed = await healGuardianBindingDrift("cadet-principal-old-uuid");
    expect(healed).toBe(true);

    // The heal repairs the channel identity address to match the JWT. The
    // principalId column is gateway-owned and no longer written locally.
    const guardian = localCadetGuardian("cadet-principal-old-uuid");
    expect(guardian).not.toBeNull();
    expect(guardian!.channel.address).toBe("cadet-principal-old-uuid");
  });

  test("repairs the local mirror toward the JWT when the gateway diverges", async () => {
    // Gateway principal diverges from the incoming JWT — the drift signal. The
    // /v1/messages trust path still reads the local mirror in this plan, so the
    // mirror is repaired toward the JWT or the actor stays `unknown`.
    createGuardianBinding({
      channel: "cadet",
      guardianExternalUserId: "cadet-principal-stale-local",
      guardianDeliveryChatId: "local",
      guardianPrincipalId: "cadet-principal-stale-local",
      verifiedVia: "startup-migration",
    });
    // Gateway address matches the local channel address so the heal can resolve
    // its local write target; only the gateway principal has drifted.
    mockGuardians = [
      gatewayGuardian("cadet-principal-gateway", "cadet-principal-stale-local"),
    ];

    const healed = await healGuardianBindingDrift("cadet-principal-jwt");
    expect(healed).toBe(true);

    // The local mirror's identity address now matches the JWT, so a subsequent
    // local trust resolution classifies the actor as guardian rather than
    // unknown. The principalId column is gateway-owned and not written locally.
    const guardian = localCadetGuardian("cadet-principal-jwt");
    expect(guardian!.channel.address).toBe("cadet-principal-jwt");
  });

  test("no-op when principals already match", async () => {
    createGuardianBinding({
      channel: "cadet",
      guardianExternalUserId: "cadet-principal-same",
      guardianDeliveryChatId: "local",
      guardianPrincipalId: "cadet-principal-same",
      verifiedVia: "startup-migration",
    });
    mockGuardians = [gatewayGuardian("cadet-principal-same")];

    const healed = await healGuardianBindingDrift("cadet-principal-same");
    expect(healed).toBe(false);
  });

  test("refuses to heal when incoming principal lacks cadet-principal- prefix", async () => {
    createGuardianBinding({
      channel: "cadet",
      guardianExternalUserId: "cadet-principal-aaa",
      guardianDeliveryChatId: "local",
      guardianPrincipalId: "cadet-principal-aaa",
      verifiedVia: "startup-migration",
    });
    mockGuardians = [gatewayGuardian("cadet-principal-aaa")];

    // External/platform principal — should NOT be adopted
    const healed = await healGuardianBindingDrift("platform-user-12345");
    expect(healed).toBe(false);

    // Guardian unchanged: the local channel identity address still resolves to
    // the original binding (principalId is gateway-owned, no longer local).
    const guardian = localCadetGuardian("cadet-principal-aaa");
    expect(guardian!.channel.address).toBe("cadet-principal-aaa");
  });

  test("refuses to heal when the gateway principal lacks cadet-principal- prefix", async () => {
    createGuardianBinding({
      channel: "cadet",
      guardianExternalUserId: "verified-phone-guardian",
      guardianDeliveryChatId: "local",
      guardianPrincipalId: "verified-phone-guardian",
      verifiedVia: "challenge",
    });
    mockGuardians = [gatewayGuardian("verified-phone-guardian")];

    // Even with a cadet-principal- incoming, don't overwrite a real binding
    const healed = await healGuardianBindingDrift("cadet-principal-attacker");
    expect(healed).toBe(false);

    // Guardian unchanged: the local channel identity address still resolves to
    // the original binding (principalId is gateway-owned, no longer local).
    const guardian = localCadetGuardian("verified-phone-guardian");
    expect(guardian!.channel.address).toBe("verified-phone-guardian");
  });

  test("returns false when gateway reports no guardian binding", async () => {
    mockGuardians = [];
    const healed = await healGuardianBindingDrift("cadet-principal-orphan");
    expect(healed).toBe(false);
  });

  test("returns false when the gateway is unreachable (null list)", async () => {
    createGuardianBinding({
      channel: "cadet",
      guardianExternalUserId: "cadet-principal-aaa",
      guardianDeliveryChatId: "local",
      guardianPrincipalId: "cadet-principal-aaa",
      verifiedVia: "startup-migration",
    });
    mockGuardians = null;

    const healed = await healGuardianBindingDrift("cadet-principal-old-uuid");
    expect(healed).toBe(false);
  });
});

mock.module("./guardian-delivery-reader.js", () => ({
  getGuardianDelivery: async () => mockGuardians,
  guardianForChannel: (list: GuardianDelivery[], channelType: string) =>
    list.find((g) => g.channelType === channelType && g.status === "active"),
}));
