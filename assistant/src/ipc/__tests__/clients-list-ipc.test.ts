/**
 * Unit tests for the same-user filter on `list_clients` over the IPC identity
 * chain.
 *
 * Regression test for the gap where the same-user filter on `GET /v1/clients`
 * (which reads `headers["x-cadet-actor-principal-id"]`) silently returned an
 * empty list over IPC because the IPC adapter did not inject the synthetic
 * actor-principal header that the HTTP adapter populates from the verified
 * `AuthContext`.
 *
 * The IPC transport's identity injection is `injectLocalActorHeader`; these
 * tests compose it with the `list_clients` handler the same way the dispatch
 * path does — sanitizer first, handler second — and assert the same-user
 * filter sees the synthetic header.
 */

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
mock.module("../../runtime/local-actor-identity.js", () => ({
  findLocalGuardianPrincipalIdFromStore: () => fakeLocalPrincipalId,
}));

// ── Real imports (after mocks) ───────────────────────

import { assistantEventHub } from "../../runtime/assistant-event-hub.js";
import { ROUTES } from "../../runtime/routes/client-routes.js";
import { injectLocalActorHeader } from "../assistant-server.js";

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
 * The dispatch path's composition under test: sanitize IPC params (which
 * injects the synthetic actor-principal header), then run the handler.
 */
function listClients() {
  const args = injectLocalActorHeader({ headers: {} });
  const result = routeFor("list_clients").handler({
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
  test("returns same-user clients in non-dev-bypass mode", () => {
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

    const parsed = clientListSchema.parse(listClients());
    const ids = parsed.clients.map((c) => c.clientId).sort();
    expect(ids).toEqual(["client-self-1", "client-self-2"]);
  });

  test("returns empty when no local guardian principal is bound (fail-closed)", () => {
    fakeLocalPrincipalId = undefined;
    registerClient({
      clientId: "client-self",
      actorPrincipalId: "guardian-local",
    });

    const parsed = clientListSchema.parse(listClients());
    expect(parsed.clients).toEqual([]);
  });

  test("dev-bypass mode returns all clients regardless of principal", () => {
    process.env.DISABLE_HTTP_AUTH = "true";
    registerClient({
      clientId: "client-self",
      actorPrincipalId: "guardian-local",
    });
    registerClient({
      clientId: "client-other",
      actorPrincipalId: "other-user",
    });

    const parsed = clientListSchema.parse(listClients());
    const ids = parsed.clients.map((c) => c.clientId).sort();
    expect(ids).toEqual(["client-other", "client-self"]);
  });

  test("the synthetic actor header is what the filter keys on", () => {
    // The regression's exact mechanism: the sanitizer must fill the header
    // the handler reads. Assert it directly so a sanitizer regression cannot
    // hide behind a coincidentally-empty hub.
    fakeLocalPrincipalId = "guardian-local";
    const args = injectLocalActorHeader({ headers: {} });
    expect(args.headers?.["x-cadet-actor-principal-id"]).toBe("guardian-local");

    fakeLocalPrincipalId = undefined;
    const unbound = injectLocalActorHeader({ headers: {} });
    expect(unbound.headers?.["x-cadet-actor-principal-id"]).toBeUndefined();
  });
});
