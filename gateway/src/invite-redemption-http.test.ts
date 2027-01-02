import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

// Capture the verified-channel mirror write without dialing the Assistant.
let ipcCallAssistantCalls: Array<{ method: string; body: unknown }> = [];
// Spread the actual module so the real IpcHandlerError/IpcTransportError
// classes (and untouched exports like ipcSuggestTrustRule) stay importable by
// later-loaded files when suites share a bun process.
const actualAssistantClient = await import("./ipc/assistant-client.js");
mock.module("./ipc/assistant-client.js", () => ({
  ...actualAssistantClient,
  ipcCallAssistant: async (method: string, opts?: { body?: unknown }) => {
    ipcCallAssistantCalls.push({ method, body: opts?.body });
    return {};
  },
}));

await import("./__tests__/test-preload.js");

const { initGatewayDb, getGatewayDb, resetGatewayDb } =
  await import("./db/connection.js");
const { contacts, contactChannels, ingressInvites } =
  await import("./db/schema.js");
const { createContactsControlPlaneProxyHandler } =
  await import("./http/routes/contacts-control-plane-proxy.js");
const { inviteRow, seedInvite, seedVoiceInvite } =
  await import("./__tests__/helpers/contact-fixtures.js");

const CALLER = "+15555550100";
const CODE = "123456";
const TOKEN = "tok_raw_abc123";
const CHANNEL = "telegram";

beforeAll(async () => {
  await initGatewayDb();
});

beforeEach(() => {
  const db = getGatewayDb();
  db.delete(ingressInvites).run();
  db.delete(contactChannels).run();
  db.delete(contacts).run();
  ipcCallAssistantCalls = [];
});

afterAll(() => {
  resetGatewayDb();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Seed a parent contact (FK target for invites). */
function seedContact(displayName = "Target Name"): void {
  const now = Date.now();
  getGatewayDb()
    .insert(contacts)
    .values({
      id: "c1",
      displayName,
      role: "contact",
      principalId: null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

function redeem(body: Record<string, unknown>) {
  return createContactsControlPlaneProxyHandler().handleRedeemInvite(
    new Request("http://localhost/v1/contacts/invites/redeem", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

test("DELETE /v1/contacts/invites/:inviteId revokes the stored invite", async () => {
  seedContact();
  const id = seedInvite();
  const res = await createContactsControlPlaneProxyHandler().handleRevokeInvite(
    new Request(`http://localhost/v1/contacts/invites/${id}`, {
      method: "DELETE",
    }),
    id,
  );
  expect(res.status).toBe(200);
  expect(inviteRow(id).status).toBe("revoked");
});

describe("POST /v1/contacts/invites/redeem", () => {
  test("empty params → 400 typed error (token required), nothing consumed", async () => {
    const res = await redeem({});
    expect((await res.json()).error.message).toContain("token is required");
    expect(res.status).toBe(400);
  });

  test("token redeem: consumes the row and returns the sanitized invite + type", async () => {
    seedContact();
    const inviteId = seedInvite();

    const res = await redeem({
      token: TOKEN,
      sourceChannel: CHANNEL,
      externalUserId: "user-1",
      externalChatId: "chat-1",
    });

    expect(res.status).toBe(200);
    const result = await res.json();
    expect(result.ok).toBe(true);
    expect(result.type).toBe("redeemed");
    expect(result.invite.id).toBe(inviteId);
    expect(result.invite.status).toBe("redeemed");
    expect(result.invite.useCount).toBe(1);
    // Redemption secrets never leave the DB.
    expect(result.invite.tokenHash).toBeUndefined();
    expect(result.invite.inviteCodeHash).toBeUndefined();
    expect(result.invite.voiceCodeHash).toBeUndefined();

    // The canonical row was consumed and the channel was mirrored once.
    expect(inviteRow(inviteId).useCount).toBe(1);
    expect(
      ipcCallAssistantCalls.filter(
        (c) => c.method === "contacts_mirror_upsert_channel",
      ),
    ).toHaveLength(1);
  });

  test("token redeem: unknown token → 400 invalid_token, nothing consumed", async () => {
    seedContact();
    const inviteId = seedInvite();

    const res = await redeem({
      token: "not-the-token",
      sourceChannel: CHANNEL,
      externalUserId: "user-1",
    });

    expect((await res.json()).error.message).toContain("invalid_token");
    expect(res.status).toBe(400);
    expect(inviteRow(inviteId).useCount).toBe(0);
  });

  test("voice redeem: returns { ok, type, memberId, inviteId } and consumes the row", async () => {
    seedContact();
    const inviteId = seedVoiceInvite();

    const res = await redeem({
      code: CODE,
      callerExternalUserId: CALLER,
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      type: "redeemed",
      memberId: "c1",
      inviteId,
    });
    expect(inviteRow(inviteId).useCount).toBe(1);
    expect(
      ipcCallAssistantCalls.filter(
        (c) => c.method === "contacts_mirror_upsert_channel",
      ),
    ).toHaveLength(1);
  });

  test("voice redeem: wrong code → 400 generic invalid_or_expired, nothing consumed", async () => {
    seedContact();
    const inviteId = seedVoiceInvite();

    const res = await redeem({
      code: "000000",
      callerExternalUserId: CALLER,
    });

    expect((await res.json()).error.message).toContain("invalid_or_expired");
    expect(res.status).toBe(400);
    expect(inviteRow(inviteId).useCount).toBe(0);
    expect(
      ipcCallAssistantCalls.some(
        (c) => c.method === "contacts_mirror_upsert_channel",
      ),
    ).toBe(false);
  });

  test("token redeem for an already-active member → already_member, NO use consumed", async () => {
    seedContact();
    const inviteId = seedInvite();
    const now = Date.now();
    getGatewayDb()
      .insert(contactChannels)
      .values({
        id: "ch1",
        contactId: "c1",
        type: CHANNEL,
        address: "user-1",
        externalChatId: "chat-1",
        status: "active",
        policy: "allow",
        interactionCount: 0,
        createdAt: now,
      })
      .run();

    const res = await redeem({
      token: TOKEN,
      sourceChannel: CHANNEL,
      externalUserId: "user-1",
    });

    expect(res.status).toBe(200);
    const result = await res.json();
    expect(result.type).toBe("already_member");
    expect(inviteRow(inviteId).useCount).toBe(0);
    // Nothing consumed → nothing to mirror.
    expect(
      ipcCallAssistantCalls.some(
        (c) => c.method === "contacts_mirror_upsert_channel",
      ),
    ).toBe(false);
  });
});
