import { beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { useGatewayRequests } from "../__tests__/requests-mock.js";

const inviteErrorResponseSchema = z.looseObject({
  ok: z.boolean(),
  error: z.string(),
});

import { useTwilioCalls } from "../__tests__/helpers/twilio-calls.js";
const calls = useTwilioCalls();

// Model the gateway `invites_redeem` IPC: the daemon redeem route is a thin
// relay (the gateway redemption engine owns validation, the atomic claim,
// and the ACL write), so the mock captures the relayed params and serves a
// scripted gateway response or a scripted relay failure.
import { IpcCallError } from "@mycadet/gateway-client/ipc-client";

const gateway = useGatewayRequests();

import { getSqlite } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { triggerInviteCall } from "./invite-service.js";
import { handleRedeemInvite as _handleRedeemInvite } from "./routes/contact-routes.js";
import { RouteError } from "./routes/errors.js";

function fakeResponse(body: unknown, status = 200) {
  return { status, json: async () => body };
}

async function handleRedeemInvite(req: Request) {
  const body = jsonObjectSchema.parse(await req.json());
  try {
    const result = await _handleRedeemInvite({ body });
    return fakeResponse(result);
  } catch (err) {
    if (err instanceof RouteError) {
      return fakeResponse({ ok: false, error: err.message }, err.statusCode);
    }
    throw err;
  }
}

async function handleTriggerInviteCall(params: {
  phoneNumber?: string;
  friendName?: string | null;
  guardianName?: string | null;
}) {
  const result = await triggerInviteCall(params);
  if (!result.ok) {
    return fakeResponse({ ok: false, error: result.error }, 400);
  }
  return fakeResponse({ ok: true, callSid: result.data.callSid });
}

await initializeDb();

function resetTables() {
  getSqlite().run("DELETE FROM contact_channels");
  getSqlite().run("DELETE FROM contacts");
}

// ---------------------------------------------------------------------------
// Redeem relay (gateway-native redemption behind the daemon route)
// ---------------------------------------------------------------------------

describe("invite redeem relay routes", () => {
  beforeEach(() => {
    resetTables();
  });

  test("POST /v1/contacts/invites/redeem — token body relays to the gateway and returns its payload", async () => {
    gateway.on("invites_redeem", {
      ok: true,
      invite: {
        id: "inv-gw-1",
        sourceChannel: "telegram",
        status: "redeemed",
        useCount: 1,
      },
      type: "redeemed",
    });

    const req = new Request("http://localhost/v1/contacts/invites/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: "raw-token-1",
        externalUserId: "redeemer-1",
        externalChatId: "chat-9",
        sourceChannel: "telegram",
        displayName: "Alice Example",
        username: "alice",
        notAContractField: "dropped",
      }),
    });

    const res = await handleRedeemInvite(req);
    const body = jsonObjectSchema.parse(await res.json());

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(jsonObjectSchema.parse(body.invite).id).toBe("inv-gw-1");
    expect(body.type).toBe("redeemed");
    // The relay forwards every shared-contract field — including the sender
    // identity fields (displayName/username) the gateway engine stamps onto
    // the new member — and nothing voice-shaped or off-contract.
    expect(gateway.calls("invites_redeem").map(({ params }) => params)).toEqual(
      [
        {
          token: "raw-token-1",
          sourceChannel: "telegram",
          externalUserId: "redeemer-1",
          externalChatId: "chat-9",
          displayName: "Alice Example",
          username: "alice",
        },
      ],
    );
  });

  test("POST /v1/contacts/invites/redeem — voice body relays code + caller and returns the voice shape", async () => {
    gateway.on("invites_redeem", {
      ok: true,
      type: "redeemed",
      memberId: "ct-target",
      inviteId: "inv-gw-2",
    });
    const code = "123456";

    const req = new Request("http://localhost/v1/contacts/invites/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        callerExternalUserId: "+15551234567",
        code,
        assistantId: "asst-1",
      }),
    });

    const res = await handleRedeemInvite(req);
    const body = jsonObjectSchema.parse(await res.json());

    expect(res.status).toBe(200);
    expect(body).toEqual({
      ok: true,
      type: "redeemed",
      memberId: "ct-target",
      inviteId: "inv-gw-2",
    });
    expect(gateway.calls("invites_redeem").map(({ params }) => params)).toEqual(
      [{ code, callerExternalUserId: "+15551234567", assistantId: "asst-1" }],
    );
  });

  test("POST /v1/contacts/invites/redeem — gateway 400 (engine reason) surfaces as 400", async () => {
    gateway.on(
      "invites_redeem",
      new IpcCallError("invalid_or_expired", {
        statusCode: 400,
        errorCode: "BAD_REQUEST",
      }),
    );

    const req = new Request("http://localhost/v1/contacts/invites/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        callerExternalUserId: "+15551234567",
        code: "000000",
      }),
    });

    const res = await handleRedeemInvite(req);
    const body = inviteErrorResponseSchema.parse(await res.json());

    expect(res.status).toBe(400);
    expect(body.ok).toBe(false);
    expect(body.error).toBe("invalid_or_expired");
  });

  test("POST /v1/contacts/invites/redeem — gateway unreachable fails CLOSED (500)", async () => {
    // The gateway is the single redemption authority; a relay failure must
    // surface as an error, never a locally-decided redemption.
    gateway.on("invites_redeem", new IpcCallError("gateway unreachable"));

    const req = new Request("http://localhost/v1/contacts/invites/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        callerExternalUserId: "+15551234567",
        code: "123456",
      }),
    });

    const res = await handleRedeemInvite(req);
    expect(res.status).toBe(500);
  });

  test("POST /v1/contacts/invites/redeem — missing token returns 400 without relaying", async () => {
    const req = new Request("http://localhost/v1/contacts/invites/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ externalUserId: "redeemer-1" }),
    });

    const res = await handleRedeemInvite(req);
    const body = inviteErrorResponseSchema.parse(await res.json());

    // No `code` and no `token` → token path; the shared contract schema
    // rejects daemon-side before any gateway round-trip.
    expect(res.status).toBe(400);
    expect(body.ok).toBe(false);
    expect(body.error).toContain("token");
    expect(gateway.callCount("invites_redeem")).toBe(0);
  });

  test("POST /v1/contacts/invites/redeem — voice code without caller identity is rejected daemon-side", async () => {
    const req = new Request("http://localhost/v1/contacts/invites/redeem", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "123456" }),
    });

    const res = await handleRedeemInvite(req);
    const body = inviteErrorResponseSchema.parse(await res.json());

    expect(res.status).toBe(400);
    expect(body.ok).toBe(false);
    expect(body.error).toContain("callerExternalUserId");
    // Rejected before any gateway round-trip.
    expect(gateway.callCount("invites_redeem")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Trigger invite call endpoint
// ---------------------------------------------------------------------------

// Invite lifecycle validation (existence/active/expiry/phone) lives in the
// gateway's triggerInviteCallNative — see the gateway proxy tests. The daemon
// only performs the provider call from the gateway-supplied fields.
describe("POST /v1/contacts/invites/:id/call", () => {
  beforeEach(() => {
    resetTables();
  });

  test("places the call from the gateway-supplied fields", async () => {
    const res = await handleTriggerInviteCall({
      phoneNumber: "+15551234567",
      friendName: "Alice",
      guardianName: "Guardian Label",
    });
    const body = jsonObjectSchema.parse(await res.json());

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.callSid).toMatch(/^CA_/);
    expect(calls()).toMatchObject([
      {
        providerCallSid: body.callSid,
        toNumber: "+15551234567",
        inviteFriendName: "Alice",
        inviteGuardianName: "Guardian Label",
      },
    ]);
  });

  test("returns 400 when phoneNumber is missing (no local invite fallback)", async () => {
    // The gateway row is the lifecycle authority and supplies the call fields;
    // the daemon has no invite store to fall back on.
    const res = await handleTriggerInviteCall({});
    const body = jsonObjectSchema.parse(await res.json());

    expect(res.status).toBe(400);
    expect(body.ok).toBe(false);
    expect(body.error).toBe("phoneNumber is required");
    expect(calls()).toHaveLength(0);
  });

  test("empty friendName falls through to the neutral-greeting contract", async () => {
    const res = await handleTriggerInviteCall({
      phoneNumber: "+15551234567",
      friendName: "   ",
      guardianName: "Guardian Label",
    });

    expect(res.status).toBe(200);
    expect(calls()[0].inviteFriendName).toBe("");
  });

  test("null guardianName falls back to the resolved guardian name", async () => {
    const res = await handleTriggerInviteCall({
      phoneNumber: "+15551234567",
      friendName: "Alice",
      guardianName: null,
    });

    expect(res.status).toBe(200);
    // resolveGuardianName() has no persona in this env, so the fallback
    // resolves to the empty-string default rather than the null passthrough.
    expect(typeof calls()[0].inviteGuardianName).toBe("string");
  });

  test("rejects an invalid destination as 400", async () => {
    const res = await handleTriggerInviteCall({ phoneNumber: "invalid" });
    const body = jsonObjectSchema.parse(await res.json());

    expect(res.status).toBe(400);
    expect(body.error).toBe("phone_number must be in E.164 format");
  });
});
