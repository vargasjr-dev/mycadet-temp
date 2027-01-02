import { beforeEach, describe, expect, test } from "bun:test";

import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { useTwilioCalls } from "../__tests__/helpers/twilio-calls.js";
const calls = useTwilioCalls();

import { getSqlite } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { triggerInviteCall } from "./invite-service.js";

function fakeResponse(body: unknown, status = 200) {
  return { status, json: async () => body };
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
