/** Same-user filtering through the IPC identity adapter and client list route. */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { z } from "zod";

// ── Module mocks (must be set up before importing the route) ─────────────

const clientListSchema = z.looseObject({
  clients: z.array(z.looseObject({ clientId: z.string() })),
});

let fakeLocalPrincipalId: string | undefined = "guardian-local";

// isHttpAuthDisabled reads the env at call time — drive it through the real
// config module instead of a mock.
mock.module("../runtime/local-actor-identity.js", () => ({
  findLocalGuardianPrincipalId: async () => fakeLocalPrincipalId,
}));

// ── Real imports (after mocks) ───────────────────────

import { assistantEventHub } from "../runtime/assistant-event-hub.js";
import { ROUTES } from "../runtime/routes/client-routes.js";
import { injectLocalActorHeader } from "./assistant-server.js";

const routeFor = (operationId: string) => {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`no route: ${operationId}`);
  }
  return route;
};

// ── Fixtures ─────────────────────────────

function registerClient(args: {
  clientId: string;
  actorPrincipalId?: string;
}): void {
  assistantEventHub.subscribe({
    type: "client",
    clientId: args.clientId,
    interfaceId: "macos",
    capabilities: ["host_bash", "host_file", "host_cu"],
    actorPrincipalId: args.actorPrincipalId,
    callback: () => {},
  });
}

function clearHub(): void {
  const ids = assistantEventHub.listClients().map((c) => c.clientId);
  for (const id of ids) {
    assistantEventHub.disposeClient(id);
  }
}

/**
 * Compose the IPC adapter with the route as the daemon dispatch does.
 */
async function listClients(headers: Record<string, string> = {}) {
  const args = injectLocalActorHeader({ headers });
  const result = await routeFor("list_clients").handler({
    ...args,
    queryParams: {},
  });
  return clientListSchema.parse(result);
}

beforeEach(() => {
  delete process.env.DISABLE_HTTP_AUTH;
  fakeLocalPrincipalId = "guardian-local";
  clearHub();
});

afterEach(() => {
  delete process.env.DISABLE_HTTP_AUTH;
});

afterAll(() => {
  mock.restore();
});

// ── Tests ─────────────────────────────

describe("assistant clients list over IPC — same-user filter", () => {
  test("returns same-user clients in non-dev-bypass mode", async () => {
    registerClient({
      clientId: "client-self-1",
      actorPrincipalId: "guardian-local",
    });
    registerClient({
      clientId: "client-self-2",
      actorPrincipalId: "guardian-local",
    });
    registerClient({
      clientId: "client-other",
      actorPrincipalId: "other-user",
    });

    const parsed = clientListSchema.parse(await listClients());
    const ids = parsed.clients.map((c) => c.clientId).sort();
    expect(ids).toEqual(["client-self-1", "client-self-2"]);
  });

  test("returns empty when no local guardian principal is bound (fail-closed)", async () => {
    fakeLocalPrincipalId = undefined;
    registerClient({
      clientId: "client-self",
      actorPrincipalId: "guardian-local",
    });

    const parsed = clientListSchema.parse(await listClients());
    expect(parsed.clients).toEqual([]);
  });

  test("auth-disabled mode still scopes direct IPC to the local guardian", async () => {
    process.env.DISABLE_HTTP_AUTH = "true";
    registerClient({
      clientId: "client-self",
      actorPrincipalId: "guardian-local",
    });
    registerClient({
      clientId: "client-other",
      actorPrincipalId: "other-user",
    });

    const parsed = clientListSchema.parse(await listClients());
    const ids = parsed.clients.map((c) => c.clientId).sort();
    expect(ids).toEqual(["client-self"]);
  });

  test("gateway-proxied requests use their actor and fail closed without one", async () => {
    registerClient({ clientId: "local", actorPrincipalId: "guardian-local" });
    registerClient({ clientId: "remote", actorPrincipalId: "remote-actor" });
    const headers = { "x-cadet-proxy-server": "ipc" };
    expect((await listClients(headers)).clients).toEqual([]);
    expect(
      (
        await listClients({
          ...headers,
          "x-cadet-actor-principal-id": "remote-actor",
        })
      ).clients.map((client) => client.clientId),
    ).toEqual(["remote"]);
  });
});
