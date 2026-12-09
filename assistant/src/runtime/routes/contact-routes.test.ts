/**
 * Unit tests for the contacts read API.
 *
 * `handleListContacts`, `handleGetContact`, and the `search_contacts`
 * no-filter case relay to the gateway rich read (`contacts_list_rich` /
 * `contacts_get_rich`), which is the source of truth for the ACL fields
 * (`status`/`policy`/`verifiedAt`/`interactionCount`/`lastInteraction`).
 * Contact-level `role` is derived at the serve layer from the gateway guardian
 * id set (never the local `contacts.role` column). These tests assert the
 * serialized response shape is gateway-sourced and unchanged for the web
 * client, that no read path falls back to the assistant DB, that role + the
 * guardian name override derive from the gateway guardian id set, and that a
 * relay failure fails closed (surfaces an error) instead of reading local ACL.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import {
  IpcCallError,
  IpcConnectError,
} from "@mycadet/gateway-client/ipc-client";
import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";

let ipcCalls: { method: string; params?: Record<string, unknown> }[] = [];
let ipcResult: unknown = {};
let ipcError: Error | undefined;

const ipcCallPersistentMock = mock(
  async (method: string, params?: Record<string, unknown>) => {
    ipcCalls.push({ method, params });
    if (ipcError) {
      throw ipcError;
    }
    return ipcResult;
  },
);

const debugLogs: string[] = [];
const realLogger = await import("../../util/logger.js");
const realGetLogger = realLogger.getLogger;
mock.module("../../util/logger.js", () => ({
  ...realLogger,
  // Wrap the real logger rather than replacing it: consumers downstream of
  // this file's load (the loop suites) call log.child(), which a bare
  // capture proxy would return undefined for.
  getLogger: (name: string) => {
    const real = realGetLogger(name);
    return new Proxy(real, {
      get: (target, prop) => {
        if (prop === "debug") {
          return (...args: unknown[]) => {
            const msg = args.find((a) => typeof a === "string");
            if (typeof msg === "string") {
              debugLogs.push(msg);
            }
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  },
}));

const actualGatewayClient = await import("../../ipc/gateway-client.js");

mock.module("../../ipc/gateway-client.js", () => ({
  ...actualGatewayClient,
  ipcCallPersistent: ipcCallPersistentMock,
}));

// Guard: fail loudly if any read path falls back to the assistant DB for ACL
// fields. The relay read paths must source role/status/stats from the gateway.
const actualContactStore = await import("../../contacts/contact-store.js");

const contactStoreReadGuard = mock(() => {
  throw new Error(
    "assistant contact-store read must not happen on the gateway relay path",
  );
});

// Filtered/native reads (search) legitimately go to the assistant DB. Drive
// them deterministically so the daemon-native response shape can be asserted.
let searchContactsResult: unknown[] = [];
const searchContactsMock = mock(() => searchContactsResult);

mock.module("../../contacts/contact-store.js", () => ({
  ...actualContactStore,
  getContact: contactStoreReadGuard,
  listContacts: contactStoreReadGuard,
  getAssistantContactMetadata: contactStoreReadGuard,
  searchContacts: searchContactsMock,
}));

// Role + the guardian name override derive from the gateway guardian id set,
// never the local `contacts.role` column. Drive the set deterministically.
let guardianIds = new Set<string>();
const getGuardianContactIdsMock = mock(async () => guardianIds);

mock.module("../../contacts/guardian-contact-reader.js", () => ({
  getGuardianContactIds: getGuardianContactIdsMock,
}));

// Make the guardian display-name override observable without a persona file.
const actualUserReference = await import("../../prompts/user-reference.js");
mock.module("../../prompts/user-reference.js", () => ({
  ...actualUserReference,
  resolveGuardianName: (name?: string | null) => `guardian:${name}`,
}));

const { handleListContacts, handleGetContact, ROUTES } =
  await import("./contact-routes.js");

// Daemon-native contact: INFO is hydrated locally; channel-level ACL fields
// (status/policy/verification) are gateway-owned and absent on native reads.
// `role` is likewise absent — the serve layer derives it from the gateway
// guardian id set.
const nativeContact = {
  id: "ct_2",
  displayName: "Bob",
  notes: null,
  contactType: "human",
  lastInteraction: 4200,
  interactionCount: 4,
  createdAt: 1000,
  updatedAt: 1500,
  userFile: "bob.md",
  channels: [
    {
      id: "ch_2",
      contactId: "ct_2",
      type: "phone",
      address: "+15550200",
      isPrimary: true,
      externalChatId: null,
      lastSeenAt: 4100,
      interactionCount: 4,
      lastInteraction: 4200,
      updatedAt: 1500,
      createdAt: 1000,
    },
  ],
};

const gatewayChannel = {
  id: "ch_1",
  contactId: "ct_1",
  type: "sms",
  address: "+15550100",
  isPrimary: true,
  externalUserId: null,
  status: "active",
  policy: "allow",
  verifiedAt: 1700,
  verifiedVia: "invite",
  lastSeenAt: 1800,
  interactionCount: 7,
  lastInteraction: 1900,
  revokedReason: null,
  blockedReason: null,
};

const gatewayContact = {
  id: "ct_1",
  displayName: "Alice",
  role: "guardian",
  notes: "a note",
  contactType: "human",
  lastInteraction: 1900,
  interactionCount: 7,
  createdAt: 1000,
  updatedAt: 1500,
  channels: [gatewayChannel],
};

describe("contacts read API relays from the gateway", () => {
  beforeEach(() => {
    ipcCalls = [];
    ipcResult = {};
    ipcError = undefined;
    ipcCallPersistentMock.mockClear();
    contactStoreReadGuard.mockClear();
    searchContactsResult = [];
    searchContactsMock.mockClear();
    guardianIds = new Set(["ct_1"]);
    getGuardianContactIdsMock.mockClear();
  });

  test("list relays to contacts_list_rich and trusts the gateway-sourced role", async () => {
    ipcResult = { ok: true, contacts: [gatewayContact] };

    const result = await handleListContacts({ limit: "50" });

    expect(ipcCalls).toEqual([
      { method: "contacts_list_rich", params: { limit: 50 } },
    ]);
    expect(result.ok).toBe(true);
    expect(result.contacts).toHaveLength(1);

    const [contact] = result.contacts;
    // Role comes straight from the relayed payload; the name override keys off
    // that role. The guardian id set is NOT consulted on relayed reads.
    expect(jsonObjectSchema.parse(contact).role).toBe("guardian");
    expect(contact.displayName).toBe("guardian:Alice");
    expect(getGuardianContactIdsMock).not.toHaveBeenCalled();
    expect(contact.interactionCount).toBe(7);
    expect(contact.lastInteraction).toBe(1900);
    const channel = jsonObjectSchema.parse(contact.channels[0]);
    expect(channel.status).toBe("active");
    expect(channel.policy).toBe("allow");
    expect(channel.verifiedAt).toBe(1700);
    expect(channel.interactionCount).toBe(7);
    expect(channel.lastInteraction).toBe(1900);
    // Channel compat echoes address into externalUserId for older clients.
    expect(channel.externalUserId).toBe("+15550100");

    expect(contactStoreReadGuard).not.toHaveBeenCalled();
  });

  test("relayed list trusts the gateway role even when the guardian id set is empty/stale", async () => {
    // Reproduces the rebind race: the gateway already returned role "guardian",
    // but the 30s guardian-id cache is empty (or fail-softed). The relayed role
    // must NOT be downgraded to "contact", and the name override must still run.
    ipcResult = { ok: true, contacts: [gatewayContact] };
    guardianIds = new Set();

    const result = await handleListContacts({ limit: "50" });

    const [contact] = result.contacts;
    expect(jsonObjectSchema.parse(contact).role).toBe("guardian");
    expect(contact.displayName).toBe("guardian:Alice");
    // Relayed reads don't consult the guardian id set (they trust the role).
    expect(getGuardianContactIdsMock).not.toHaveBeenCalled();
    expect(contactStoreReadGuard).not.toHaveBeenCalled();
  });

  test("relayed get trusts the gateway role even when the guardian id set is empty/stale", async () => {
    ipcResult = { ok: true, contact: gatewayContact };
    guardianIds = new Set();

    const result = await handleGetContact("ct_1");

    expect(result.contact.role).toBe("guardian");
    expect(result.contact.displayName).toBe("guardian:Alice");
    expect(getGuardianContactIdsMock).not.toHaveBeenCalled();
    expect(contactStoreReadGuard).not.toHaveBeenCalled();
  });

  test("list forwards the role filter to the gateway", async () => {
    ipcResult = { ok: true, contacts: [] };

    await handleListContacts({ limit: "10", role: "guardian" });

    expect(ipcCalls).toEqual([
      {
        method: "contacts_list_rich",
        params: { limit: 10, role: "guardian" },
      },
    ]);
  });

  test("list fails closed when the gateway relay is unavailable", async () => {
    ipcError = new IpcCallError("gateway down", {
      statusCode: 503,
      errorCode: "UNAVAILABLE",
    });

    await expect(handleListContacts({ limit: "50" })).rejects.toMatchObject({
      message: "gateway down",
      statusCode: 503,
    });
    // No assistant-DB fallback read.
    expect(contactStoreReadGuard).not.toHaveBeenCalled();
  });

  test("list surfaces a missing gateway socket as 503", async () => {
    ipcError = new IpcConnectError("connect ENOENT", "ENOENT");

    await expect(handleListContacts({ limit: "50" })).rejects.toMatchObject({
      statusCode: 503,
      code: "SERVICE_UNAVAILABLE",
    });
    expect(contactStoreReadGuard).not.toHaveBeenCalled();
  });

  test("get relays to contacts_get_rich and serializes the gateway ACL fields", async () => {
    ipcResult = { ok: true, contact: gatewayContact };

    const result = await handleGetContact("ct_1");

    expect(ipcCalls).toEqual([
      { method: "contacts_get_rich", params: { contactId: "ct_1" } },
    ]);
    expect(result.ok).toBe(true);
    expect(result.contact.role).toBe("guardian");
    expect(result.contact.displayName).toBe("guardian:Alice");
    expect(result.contact.interactionCount).toBe(7);
    const channel = jsonObjectSchema.parse(result.contact.channels[0]);
    expect(channel.status).toBe("active");
    expect(channel.externalUserId).toBe("+15550100");
    expect(contactStoreReadGuard).not.toHaveBeenCalled();
  });

  test("get surfaces a clean gateway not-found as a 404", async () => {
    ipcResult = null;

    await expect(handleGetContact("missing")).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(contactStoreReadGuard).not.toHaveBeenCalled();
  });

  test("get fails closed on a relay failure (no assistant-DB fallback)", async () => {
    ipcError = new IpcCallError("gateway down", {
      statusCode: 503,
      errorCode: "UNAVAILABLE",
    });

    await expect(handleGetContact("ct_1")).rejects.toMatchObject({
      message: "gateway down",
      statusCode: 503,
    });
    expect(contactStoreReadGuard).not.toHaveBeenCalled();
  });

  test("search no-filter relays to the gateway list read", async () => {
    ipcResult = { ok: true, contacts: [gatewayContact] };

    const route = ROUTES.find((r) => r.operationId === "search_contacts");
    expect(route).toBeDefined();

    const contacts = z
      .array(
        z.looseObject({
          role: z.string(),
          interactionCount: z.number(),
          channels: z.array(z.looseObject({ status: z.string() })),
        }),
      )
      .parse(await route!.handler({ body: {} }));

    expect(ipcCalls).toEqual([
      { method: "contacts_list_rich", params: { limit: 50 } },
    ]);
    expect(contacts[0].role).toBe("guardian");
    expect(contacts[0].interactionCount).toBe(7);
    expect(contacts[0].channels[0].status).toBe("active");
    expect(contactStoreReadGuard).not.toHaveBeenCalled();
  });
});

// Gateway rich-read for the native contact (ct_2), with telemetry values
// DISTINCT from the local nativeContact fixture so tests can prove the served
// telemetry is gateway-sourced (hydrated), not the local aggregation.
const nativeGatewayRead = {
  id: "ct_2",
  displayName: "Bob",
  role: "contact",
  notes: null,
  contactType: "human",
  lastInteraction: 9200,
  interactionCount: 11,
  autoApproveThreshold: "high",
  createdAt: 1000,
  updatedAt: 1500,
  channels: [
    {
      id: "ch_2",
      contactId: "ct_2",
      type: "phone",
      address: "+15550200",
      isPrimary: true,
      externalUserId: null,
      status: "active",
      policy: "allow",
      verifiedAt: null,
      verifiedVia: null,
      lastSeenAt: 9100,
      interactionCount: 11,
      lastInteraction: 9200,
      revokedReason: null,
      blockedReason: null,
    },
  ],
};

describe("filtered/native contact reads: daemon filters, gateway hydrates telemetry", () => {
  const listRoute = ROUTES.find((r) => r.operationId === "listContacts")!;
  const listResponseSchema = listRoute.responseBody;
  const searchRoute = ROUTES.find((r) => r.operationId === "search_contacts")!;
  const searchResponseSchema = searchRoute.responseBody;
  if (
    !(listResponseSchema instanceof z.ZodType) ||
    !(searchResponseSchema instanceof z.ZodType)
  ) {
    throw new Error("Expected contact route response schemas");
  }

  beforeEach(() => {
    ipcCalls = [];
    // Telemetry hydration relays `contacts_list_rich` with an ids filter; return
    // the gateway rich-read for ct_2 by default so hydration succeeds.
    ipcResult = { ok: true, contacts: [nativeGatewayRead] };
    ipcError = undefined;
    ipcCallPersistentMock.mockClear();
    contactStoreReadGuard.mockClear();
    searchContactsResult = [];
    searchContactsMock.mockClear();
    guardianIds = new Set();
    getGuardianContactIdsMock.mockClear();
  });

  test("query-filtered list hydrates telemetry from the gateway (not local aggregation)", async () => {
    searchContactsResult = [nativeContact];

    const result = await handleListContacts({ query: "Bob", limit: "10" });

    // Filtering stays daemon-native; telemetry is hydrated via an ids-scoped
    // gateway rich read.
    expect(searchContactsMock).toHaveBeenCalled();
    expect(ipcCalls).toEqual([
      { method: "contacts_list_rich", params: { ids: ["ct_2"] } },
    ]);

    const [contact] = result.contacts;
    // Telemetry comes from the gateway (11/9200/9100), NOT the local fixture
    // (4/4200/4100).
    expect(contact.interactionCount).toBe(11);
    expect(contact.lastInteraction).toBe(9200);
    expect(jsonObjectSchema.parse(contact).autoApproveThreshold).toBe("high");
    const channel = jsonObjectSchema.parse(contact.channels[0]);
    expect(channel.interactionCount).toBe(11);
    expect(channel.lastSeenAt).toBe(9100);
    expect(channel.lastInteraction).toBe(9200);
    expect(channel.externalUserId).toBe("+15550200");
    // Non-guardian id derives role "contact" (no name override).
    expect(jsonObjectSchema.parse(contact).role).toBe("contact");
    expect(contact.displayName).toBe("Bob");
    // Channel-level ACL fields (status/policy) are gateway-owned and absent on
    // the daemon-native shape.
    expect("status" in channel).toBe(false);
    expect(() => listResponseSchema.parse(result)).not.toThrow();
  });

  test("telemetry degrades to default (0 counts, null timestamps) when the gateway hydration fails", async () => {
    searchContactsResult = [nativeContact];
    ipcError = new IpcCallError("gateway down", {
      statusCode: 503,
      errorCode: "UNAVAILABLE",
    });

    const result = await handleListContacts({ query: "Bob", limit: "10" });

    // Search results are still returned; the interaction counts default to 0
    // (never null, so callers render a real number) and the timestamps null.
    const [contact] = result.contacts;
    expect(contact.interactionCount).toBe(0);
    expect(contact.lastInteraction).toBeNull();
    expect(jsonObjectSchema.parse(contact).autoApproveThreshold).toBeNull();
    const channel = jsonObjectSchema.parse(contact.channels[0]);
    expect(channel.interactionCount).toBe(0);
    expect(channel.lastSeenAt).toBeNull();
    expect(contact.displayName).toBe("Bob");
    expect(() => listResponseSchema.parse(result)).not.toThrow();
  });

  test("daemon-native search stamps role guardian + the name override from the gateway id set", async () => {
    searchContactsResult = [nativeContact];
    guardianIds = new Set(["ct_2"]);

    const result = await handleListContacts({ query: "Bob", limit: "10" });

    expect(searchContactsMock).toHaveBeenCalled();
    const [contact] = result.contacts;
    expect(jsonObjectSchema.parse(contact).role).toBe("guardian");
    expect(contact.displayName).toBe("guardian:Bob");
    expect(getGuardianContactIdsMock).toHaveBeenCalled();
  });

  test("fail-soft: an empty guardian id set yields role contact with no override", async () => {
    searchContactsResult = [nativeContact];
    guardianIds = new Set();

    const result = await handleListContacts({ query: "Bob", limit: "10" });

    const [contact] = result.contacts;
    expect(jsonObjectSchema.parse(contact).role).toBe("contact");
    expect(contact.displayName).toBe("Bob");
  });

  test("POST search with a filter hydrates telemetry and validates against the response schema", async () => {
    searchContactsResult = [nativeContact];

    const contacts = await searchRoute.handler({ body: { query: "Bob" } });
    const parsed = z
      .array(
        z.looseObject({
          interactionCount: z.number().nullable(),
        }),
      )
      .parse(contacts);

    expect(searchContactsMock).toHaveBeenCalled();
    expect(ipcCalls).toEqual([
      { method: "contacts_list_rich", params: { ids: ["ct_2"] } },
    ]);
    expect(parsed[0].interactionCount).toBe(11);
    expect(() => searchResponseSchema.parse(contacts)).not.toThrow();
  });
});
/** Invoke the inline `search_contacts` POST route handler with a request body. */
async function searchContactsRoute(body: Record<string, unknown>) {
  const route = ROUTES.find((r) => r.operationId === "search_contacts");
  if (!route) {
    throw new Error("search_contacts route not found");
  }
  return z.array(jsonObjectSchema).parse(await route.handler({ body }));
}

function relayGatewayContact(overrides: Record<string, unknown> = {}) {
  return {
    id: "gw-1",
    displayName: "Gateway Contact",
    role: "contact",
    notes: null,
    contactType: "human",
    interactionCount: 2,
    lastInteraction: 100,
    createdAt: 1699000000,
    updatedAt: 1700000000,
    channels: [
      {
        id: "ch-1",
        contactId: "gw-1",
        type: "telegram",
        address: "tg-001",
        isPrimary: true,
        // The gateway leaves externalUserId null; the daemon's withChannelCompat
        // re-derives it from address on the relayed payload.
        externalUserId: null,
        status: "active",
        policy: "allow",
        verifiedAt: null,
        verifiedVia: null,
        lastSeenAt: null,
        interactionCount: 2,
        lastInteraction: 100,
        revokedReason: null,
        blockedReason: null,
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  ipcStub = () => undefined;
  relayIpcCalls.length = 0;
  localCalls.length = 0;
  debugLogs.length = 0;
  listContactsArgs.length = 0;
  relayGuardianIds = new Set();
  relaySearchContactsResult = null;
});

/**
 * Pin the daemon-native gateway boundary: the query/filter is resolved LOCALLY,
 * so the gateway is NEVER asked to RESOLVE it. The only permitted gateway IPC on
 * these paths is the telemetry overlay (`hydrateTelemetryFromGateway`), and it
 * must carry ONLY the already-resolved result-set `ids` — never the
 * query/contactType/channelType/channelAddress/role/limit filter params. The
 * exact `toEqual({ ids })` match guarantees no filter key leaked into the relay.
 */
function expectOnlyIdsScopedTelemetryHydration(expectedIds: string[]) {
  expect(relayIpcCalls.map((c) => c.method)).toEqual(["contacts_list_rich"]);
  expect(relayIpcCalls[0]?.params).toEqual({ ids: expectedIds });
}

/** Telemetry-overlay stub: gateway returns rich telemetry for the ids-scoped
 * hydration read, keyed to the locally-resolved contact. */
function telemetryHydrationStub(id: string, interactionCount: number): IpcStub {
  return (method) => {
    if (method === "contacts_list_rich") {
      return {
        ok: true,
        contacts: [relayGatewayContact({ id, interactionCount })],
      };
    }
    return undefined;
  };
}

describe("handleListContacts relay", () => {
  beforeEach(() => {
    relayReadsActive = true;
  });
  afterEach(() => {
    relayReadsActive = false;
  });
  test("non-search read serves gateway contacts and does NOT read assistant DB", async () => {
    ipcStub = (method) => {
      if (method === "contacts_list_rich") {
        return { ok: true, contacts: [relayGatewayContact()] };
      }
      return undefined;
    };

    const result = await handleListContacts({ limit: "50" });

    expect(relayIpcCalls.map((c) => c.method)).toEqual(["contacts_list_rich"]);
    expect(localCalls).toEqual([]);
    expect(result.contacts).toHaveLength(1);
    expect(result.contacts[0].id).toBe("gw-1");
    // The daemon's withChannelCompat re-derives externalUserId = address even
    // though the gateway emits null — the client-facing guarantee holds.
    const ch = result.contacts[0].channels[0];
    expect(ch).toMatchObject({ externalUserId: ch.address });
  });

  test("trusts the gateway-relayed guardian role + applies the name override regardless of the id-set cache", async () => {
    // Relayed read carries role "guardian" from the gateway. The guardian id
    // set is empty/stale (rebind race) but must NOT downgrade the role; the
    // name override keys off the relayed role.
    relayGuardianIds = new Set();
    ipcStub = () => ({
      ok: true,
      contacts: [
        relayGatewayContact({ role: "guardian", displayName: "Real Name" }),
      ],
    });

    const result = await handleListContacts({});
    expect(result.contacts[0].role).toBe("guardian");
    expect(result.contacts[0].displayName).toBe("Your Guardian");
  });

  test("fails closed on IPC failure (no assistant-DB fallback)", async () => {
    ipcStub = () => {
      throw new Error("gateway down");
    };

    await expect(handleListContacts({})).rejects.toThrow("gateway down");

    expect(relayIpcCalls.map((c) => c.method)).toEqual(["contacts_list_rich"]);
    expect(localCalls).toEqual([]);
  });

  test("search params stay daemon-native; query stays local while ids-scoped gateway telemetry is overlaid", async () => {
    // The query is resolved LOCALLY (searchContacts) and the boundary note is
    // logged. The gateway is NOT asked to resolve the query — its only call is
    // the ids-scoped telemetry overlay, which then hydrates interactionCount.
    ipcStub = telemetryHydrationStub("search-1", 7);

    const result = await handleListContacts({ query: "alice" });

    expect(localCalls).toContain("searchContacts");
    expectOnlyIdsScopedTelemetryHydration(["search-1"]);
    expect(result.contacts[0].id).toBe("search-1");
    expect(result.contacts[0].interactionCount).toBe(7);
    expect(debugLogs.some((m) => m.includes("daemon-native"))).toBe(true);
  });

  test("contactType filter stays daemon-native; filter never relayed, only ids-scoped telemetry overlaid", async () => {
    // If contactType were relayed, the gateway would apply it AFTER its limit
    // and could under-return. We resolve it daemon-native instead (SQL filter
    // BEFORE the limit). The gateway is consulted ONLY for the ids-scoped
    // telemetry overlay — never to resolve the contactType filter.
    ipcStub = telemetryHydrationStub("local-1", 3);

    const result = await handleListContacts({
      contactType: "assistant",
      limit: "50",
    });

    expect(localCalls).toEqual(["listContacts"]);
    // contactType + limit are pushed into the SQL-filtered daemon read (the
    // daemon-native listContacts filters contactType BEFORE applying limit).
    expect(listContactsArgs).toEqual([{ limit: 50, contactType: "assistant" }]);
    expectOnlyIdsScopedTelemetryHydration(["local-1"]);
    expect(result.contacts[0].id).toBe("local-1");
    expect(result.contacts[0].contactType).toBe("assistant");
    expect(result.contacts[0].interactionCount).toBe(3);
    expect(debugLogs.some((m) => m.includes("daemon-native"))).toBe(true);
  });

  test("contactType filters daemon-native; role is gateway-owned and no longer a local predicate", async () => {
    await handleListContacts({ contactType: "human", role: "guardian" });

    expect(listContactsArgs).toEqual([{ limit: 50, contactType: "human" }]);
    // `role` is neither pushed to the local SQL read NOR relayed to the gateway
    // as a filter — the sole gateway call is the ids-scoped telemetry overlay.
    expectOnlyIdsScopedTelemetryHydration(["local-1"]);
  });
});

describe("search_contacts route relay boundary", () => {
  beforeEach(() => {
    relayReadsActive = true;
  });
  afterEach(() => {
    relayReadsActive = false;
  });
  test("real query stays daemon-native; query stays local while ids-scoped telemetry is overlaid", async () => {
    // Query resolved locally; boundary note logged. The gateway is only asked
    // for the ids-scoped telemetry overlay, never to resolve the query.
    ipcStub = telemetryHydrationStub("search-1", 5);

    const contacts = await searchContactsRoute({ query: "alice" });

    expect(localCalls).toContain("searchContacts");
    expectOnlyIdsScopedTelemetryHydration(["search-1"]);
    expect(contacts[0].id).toBe("search-1");
    expect(contacts[0].interactionCount).toBe(5);
    expect(debugLogs.some((m) => m.includes("daemon-native"))).toBe(true);
  });

  test("real channelAddress stays daemon-native; filter stays local, only ids-scoped telemetry overlaid", async () => {
    ipcStub = telemetryHydrationStub("search-1", 5);

    const contacts = await searchContactsRoute({ channelAddress: "tg-001" });

    expect(localCalls).toContain("searchContacts");
    // channelAddress never reaches the gateway — the sole call carries only ids.
    expectOnlyIdsScopedTelemetryHydration(["search-1"]);
    expect(contacts[0].id).toBe("search-1");
  });

  test("real channelType stays daemon-native; filter stays local, only ids-scoped telemetry overlaid", async () => {
    ipcStub = telemetryHydrationStub("search-1", 5);

    const contacts = await searchContactsRoute({ channelType: "telegram" });

    expect(localCalls).toContain("searchContacts");
    // channelType never reaches the gateway — the sole call carries only ids.
    expectOnlyIdsScopedTelemetryHydration(["search-1"]);
    expect(contacts[0].id).toBe("search-1");
  });

  test("telemetry hydration is FAIL-SOFT: a throwing gateway read still returns locally-resolved contacts with default telemetry (0 counts, null timestamps)", async () => {
    ipcStub = (method) => {
      if (method === "contacts_list_rich") {
        throw new Error("gateway telemetry down");
      }
      return undefined;
    };

    const contacts = await searchContactsRoute({ query: "alice" });

    // The query is resolved locally; the throwing telemetry overlay degrades the
    // interaction count to 0 (never null, so callers render a real number) and
    // the timestamps to null, so the search STILL returns its local result.
    expect(localCalls).toContain("searchContacts");
    expectOnlyIdsScopedTelemetryHydration(["search-1"]);
    expect(contacts[0].id).toBe("search-1");
    expect(contacts[0].interactionCount).toBe(0);
    expect(contacts[0].lastInteraction).toBeNull();
  });

  test("channel telemetry overlays via (type,address) fallback when the local channel id differs from the gateway id", async () => {
    // Legacy/unaligned channel: the daemon-native read resolves a channel whose
    // LOCAL uuid differs from the GATEWAY uuid for the same (type, address). The
    // id lookup misses, so telemetry must land via the (type, lower(address))
    // fallback rather than fail-softing to null.
    relaySearchContactsResult = [
      {
        id: "search-1",
        displayName: "Search Contact",
        role: "contact",
        contactType: "human",
        interactionCount: 0,
        channels: [
          {
            id: "local-ch-uuid",
            contactId: "search-1",
            type: "telegram",
            // Mixed-case to also pin the NOCASE (lowercase) address match.
            address: "TG-001",
            isPrimary: true,
            externalUserId: null,
            status: "active",
            policy: "allow",
            verifiedAt: null,
            verifiedVia: null,
            lastSeenAt: null,
            interactionCount: 0,
            lastInteraction: null,
            revokedReason: null,
            blockedReason: null,
          },
        ],
      },
    ];
    ipcStub = (method) => {
      if (method === "contacts_list_rich") {
        return {
          ok: true,
          contacts: [
            relayGatewayContact({
              id: "search-1",
              interactionCount: 9,
              channels: [
                {
                  // DIFFERENT uuid than the local channel; same (type, address).
                  id: "gateway-ch-uuid",
                  contactId: "search-1",
                  type: "telegram",
                  address: "tg-001",
                  isPrimary: true,
                  externalUserId: null,
                  status: "active",
                  policy: "allow",
                  verifiedAt: null,
                  verifiedVia: null,
                  lastSeenAt: 555,
                  interactionCount: 9,
                  lastInteraction: 777,
                  revokedReason: null,
                  blockedReason: null,
                },
              ],
            }),
          ],
        };
      }
      return undefined;
    };

    const contacts = await searchContactsRoute({ query: "alice" });

    expect(localCalls).toContain("searchContacts");
    expectOnlyIdsScopedTelemetryHydration(["search-1"]);
    const ch = z.array(jsonObjectSchema).parse(contacts[0].channels)[0];
    expect(ch.interactionCount).toBe(9);
    expect(ch.lastSeenAt).toBe(555);
    expect(ch.lastInteraction).toBe(777);
  });

  test("empty/whitespace query with no filters relays through the gateway", async () => {
    ipcStub = (method) => {
      if (method === "contacts_list_rich") {
        return { ok: true, contacts: [relayGatewayContact()] };
      }
      return undefined;
    };

    const contacts = await searchContactsRoute({ query: "   " });

    expect(relayIpcCalls.map((c) => c.method)).toEqual(["contacts_list_rich"]);
    expect(localCalls).toEqual([]);
    expect(contacts[0].id).toBe("gw-1");
    expect(debugLogs.some((m) => m.includes("daemon-native"))).toBe(false);
  });

  test("no params at all relays through the gateway", async () => {
    ipcStub = (method) => {
      if (method === "contacts_list_rich") {
        return { ok: true, contacts: [relayGatewayContact()] };
      }
      return undefined;
    };

    const contacts = await searchContactsRoute({});

    expect(relayIpcCalls.map((c) => c.method)).toEqual(["contacts_list_rich"]);
    expect(localCalls).toEqual([]);
    expect(contacts[0].id).toBe("gw-1");
  });
});

describe("handleGetContact relay", () => {
  beforeEach(() => {
    relayReadsActive = true;
  });
  afterEach(() => {
    relayReadsActive = false;
  });
  test("serves the gateway contact and does NOT read the assistant DB", async () => {
    ipcStub = (method) => {
      if (method === "contacts_get_rich") {
        return { ok: true, contact: relayGatewayContact() };
      }
      return undefined;
    };

    const result = await handleGetContact("gw-1");

    expect(relayIpcCalls.map((c) => c.method)).toEqual(["contacts_get_rich"]);
    expect(localCalls).toEqual([]);
    expect(result.contact.id).toBe("gw-1");
    expect(result.assistantMetadata).toBeUndefined();
    // Relayed reads must carry contact-level timestamps — the CLI's detail
    // formatter calls new Date(createdAt/updatedAt) unconditionally, so dropping
    // them surfaces as a RangeError ("Invalid time value").
    const contact = result.contact;
    expect(contact.createdAt).toBe(1699000000);
    expect(contact.updatedAt).toBe(1700000000);
  });

  test("trusts the gateway-relayed guardian role + applies the name override regardless of the id-set cache", async () => {
    // Empty/stale guardian id set must not downgrade a relayed guardian.
    relayGuardianIds = new Set();
    ipcStub = () => ({
      ok: true,
      contact: relayGatewayContact({
        role: "guardian",
        displayName: "Real Name",
      }),
    });

    const result = await handleGetContact("gw-1");
    expect(result.contact.role).toBe("guardian");
    expect(result.contact.displayName).toBe("Your Guardian");
  });

  test("returns assistantMetadata when present", async () => {
    ipcStub = () => ({
      ok: true,
      contact: relayGatewayContact(),
      assistantMetadata: {
        contactId: "gw-1",
        species: "cadet",
        metadata: { model: "opus" },
      },
    });

    const result = await handleGetContact("gw-1");
    expect(result.assistantMetadata).toEqual({
      contactId: "gw-1",
      species: "cadet",
      metadata: { model: "opus" },
    });
  });

  test("throws NotFoundError on gateway not-found (no fallback)", async () => {
    ipcStub = () => null;

    await expect(handleGetContact("nope")).rejects.toThrow(
      'Contact "nope" not found',
    );
    expect(localCalls).toEqual([]);
  });

  test("fails closed on IPC transport failure (no assistant-DB fallback)", async () => {
    ipcStub = () => {
      throw new Error("gateway down");
    };

    await expect(handleGetContact("gw-1")).rejects.toThrow("gateway down");

    expect(relayIpcCalls.map((c) => c.method)).toEqual(["contacts_get_rich"]);
    expect(localCalls).toEqual([]);
  });

  test("clean gateway not-found surfaces as a 404 for unknown ids", async () => {
    ipcStub = () => null;

    await expect(handleGetContact("missing")).rejects.toThrow(
      'Contact "missing" not found',
    );
    expect(relayIpcCalls.map((c) => c.method)).toEqual(["contacts_get_rich"]);
    expect(localCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Relay-reads integration coverage (folded from src/contacts-relay-reads.test.ts)
//
// The route-contract describes above run against STRICT guards: any
// assistant-DB read on the relay path throws. The folded describes exercise
// the daemon-native filter surfaces and telemetry overlays, which need
// permissive fixtures, so the shared seams' registrations below branch on a
// flag that only the folded describes set.
// ---------------------------------------------------------------------------

type IpcStub = (method: string, params?: Record<string, unknown>) => unknown;
let relayReadsActive = false;
const relayIpcCalls: Array<{
  method: string;
  params?: Record<string, unknown>;
}> = [];
let ipcStub: IpcStub = () => undefined;
const localCalls: string[] = [];
const listContactsArgs: Array<{ limit?: number; contactType?: string }> = [];
let relayGuardianIds = new Set<string>();
let relaySearchContactsResult: unknown[] | null = null;

mock.module("../../prompts/user-reference.js", () => ({
  ...actualUserReference,
  resolveGuardianName: (name?: string | null) =>
    relayReadsActive ? "Your Guardian" : `guardian:${name}`,
}));

mock.module("../../contacts/guardian-contact-reader.js", () => ({
  getGuardianContactIds: async () =>
    relayReadsActive ? relayGuardianIds : getGuardianContactIdsMock(),
}));

mock.module("../../ipc/gateway-client.js", () => ({
  ...actualGatewayClient,
  ipcCallPersistent: async (
    method: string,
    params?: Record<string, unknown>,
  ) => {
    if (relayReadsActive) {
      relayIpcCalls.push({ method, params });
      return ipcStub(method, params);
    }
    return ipcCallPersistentMock(method, params);
  },
}));

mock.module("../../contacts/contact-store.js", () => ({
  ...actualContactStore,
  getContact: (id: string) => {
    if (!relayReadsActive) {
      return contactStoreReadGuard();
    }
    localCalls.push("getContact");
    if (id === "missing") {
      return null;
    }
    return {
      id,
      displayName: "Local Contact",
      role: "contact",
      contactType: "human",
      interactionCount: 0,
      channels: [],
    };
  },
  listContacts: (limit?: number, contactType?: string) => {
    if (!relayReadsActive) {
      return contactStoreReadGuard();
    }
    localCalls.push("listContacts");
    listContactsArgs.push({ limit, contactType });
    return [
      {
        id: "local-1",
        displayName: "Local Contact",
        role: "contact",
        contactType: contactType ?? "human",
        interactionCount: 0,
        channels: [],
      },
    ];
  },
  getAssistantContactMetadata: () => {
    if (!relayReadsActive) {
      return contactStoreReadGuard();
    }
    localCalls.push("getAssistantContactMetadata");
    return undefined;
  },
  searchContacts: () => {
    if (!relayReadsActive) {
      return searchContactsMock();
    }
    localCalls.push("searchContacts");
    return (
      relaySearchContactsResult ?? [
        {
          id: "search-1",
          displayName: "Search Contact",
          role: "contact",
          contactType: "human",
          interactionCount: 0,
          channels: [],
        },
      ]
    );
  },
}));
