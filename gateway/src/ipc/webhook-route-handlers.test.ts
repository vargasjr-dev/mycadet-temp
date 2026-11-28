/**
 * The registry is what decides whether an inbound webhook is answered, so the
 * IPC surface has to refuse reserved types and paths the store would not
 * store, and otherwise show back exactly what it wrote.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
} from "bun:test";

import "../__tests__/test-preload.js";

import {
  ListWebhookRoutesIpcResponseSchema,
  RegisterWebhookRouteIpcResponseSchema,
  UnregisterWebhookRouteIpcResponseSchema,
} from "@mycadet/gateway-client/gateway-ipc-contracts";

import {
  getGatewayDb,
  initGatewayDb,
  resetGatewayDb,
} from "../db/connection.js";
import { webhookIngressRoutes } from "../db/schema.js";
import { webhookRouteRoutes } from "./webhook-route-handlers.js";

// The watcher runs exactly as imported — no options to fake — so the store
// mock below, which counts its settles, is installed before it loads and it
// is imported after.
const actualStore = await import("../db/webhook-ingress-route-store.js");
// Snapshot the function before the mock below patches the module's live
// namespace, so the wrapper's call-through reaches the real store.
const actualReconcileStore = actualStore.reconcilePluginWebhookIngressRoutes;

let settles = 0;

mock.module("../db/webhook-ingress-route-store.js", () => ({
  ...actualStore,
  reconcilePluginWebhookIngressRoutes: (
    ...args: Parameters<typeof actualStore.reconcilePluginWebhookIngressRoutes>
  ) => {
    settles += 1;
    return actualReconcileStore(...args);
  },
}));

const { pollPluginWebhookRoutes, startPluginIngressWebhookRouteWatcher } =
  await import("../channels/plugin-webhook-route-sync.js");

const PATH = "/webhooks/telegram";

function route(method: string) {
  const found = webhookRouteRoutes.find((r) => r.method === method);
  if (!found) throw new Error(`No route registered for ${method}`);
  return found;
}

const register = (params: Record<string, unknown>) =>
  route("register_webhook_route").handler(params);
const unregister = (params: Record<string, unknown>) =>
  route("unregister_webhook_route").handler(params);
const list = () => route("list_webhook_routes").handler();

const ambientWorkspaceDir = process.env.CADET_WORKSPACE_DIR;
const workspaceDir = mkdtempSync(join(tmpdir(), "webhook-route-handlers-"));

beforeAll(async () => {
  process.env.CADET_WORKSPACE_DIR = workspaceDir;
  resetGatewayDb();
  await initGatewayDb();
});

afterAll(() => {
  if (ambientWorkspaceDir === undefined) {
    delete process.env.CADET_WORKSPACE_DIR;
  } else {
    process.env.CADET_WORKSPACE_DIR = ambientWorkspaceDir;
  }
  resetGatewayDb();
  rmSync(workspaceDir, { recursive: true, force: true });
});

beforeEach(() => {
  getGatewayDb().delete(webhookIngressRoutes).run();
});

describe("register_webhook_route", () => {
  it("rejects params the store could never key on", () => {
    const schema = route("register_webhook_route").schema;

    expect(schema?.safeParse({ path: PATH, type: "telegram" }).success).toBe(
      true,
    );
    expect(schema?.safeParse({ path: "", type: "telegram" }).success).toBe(
      false,
    );
    expect(schema?.safeParse({ path: PATH, type: "" }).success).toBe(false);
    expect(schema?.safeParse({ path: PATH }).success).toBe(false);
  });

  it("returns the stored row and shows it in the listing", () => {
    const result = register({
      path: PATH,
      type: "telegram",
      source: "bot-1",
    }) as { disabled: false; route: unknown };

    expect(result).toEqual({
      disabled: false,
      route: {
        path: PATH,
        type: "telegram",
        source: "bot-1",
        match: "exact",
        createdAt: expect.any(Number),
        lastRegisteredAt: expect.any(Number),
      },
    });
    expect(list()).toEqual({ routes: [result.route] });
  });

  it("stores an unattributed route with a null source", () => {
    register({ path: PATH, type: "telegram" });

    expect(list()).toEqual({
      routes: [expect.objectContaining({ source: null })],
    });
  });

  it("refuses the type the plugin reconcile owns, with a client error", () => {
    // Rows of that type are the reconcile's to keep or remove, so a caller
    // claiming one would lose it the moment no plugin declares its path.
    let thrown: unknown;
    try {
      register({ path: PATH, type: "plugin", source: "meeting-bot" });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toMatchObject({
      statusCode: 400,
      code: "reserved_webhook_route_type",
    });
    expect(list()).toEqual({ routes: [] });
  });

  it("throws on a path outside the webhook namespace", () => {
    expect(() => register({ path: "/v1/admin", type: "telegram" })).toThrow();
    expect(() =>
      register({ path: "/webhooks/../admin", type: "telegram" }),
    ).toThrow();
    expect(list()).toEqual({ routes: [] });
  });
});

describe("shared IPC contract", () => {
  it("answers every method in the shape the daemon parses", () => {
    expect(
      RegisterWebhookRouteIpcResponseSchema.safeParse(
        register({ path: PATH, type: "telegram" }),
      ).success,
    ).toBe(true);

    expect(
      RegisterWebhookRouteIpcResponseSchema.safeParse(
        register({ path: PATH, type: "telegram", source: "bot-1" }),
      ).success,
    ).toBe(true);
    expect(ListWebhookRoutesIpcResponseSchema.safeParse(list()).success).toBe(
      true,
    );
    expect(
      UnregisterWebhookRouteIpcResponseSchema.safeParse(
        unregister({ path: PATH }),
      ).success,
    ).toBe(true);
  });
});

describe("unregister_webhook_route", () => {
  it("removes a registered route and reports it", () => {
    register({ path: PATH, type: "telegram" });

    expect(unregister({ path: PATH })).toEqual({ removed: true });
    expect(list()).toEqual({ routes: [] });
  });

  it("reports a path it never held", () => {
    expect(unregister({ path: PATH })).toEqual({ removed: false });
  });

  it("asks the reconcile to reclaim a removed plugin-namespace path", async () => {
    // A daemon-claimed row can be the only entry admitting a servable plugin
    // route, so its removal arms the poll to settle the namespace again. The
    // poll only runs a settle while armed, so settle invocations are the
    // observable. A non-namespace removal is the control: it must arm nothing.
    const pollSettles = async (arm: () => void): Promise<number> => {
      const unwatch = startPluginIngressWebhookRouteWatcher();
      // The watcher reconciles once at startup; measure only what the poll
      // does from here, so the arm has to happen after that.
      const baseline = settles;
      arm();
      // The deferred settle is a zero-delay timer: advance a faked clock over
      // it rather than waiting one out. The fake window opens and closes here,
      // so the rest of the file never runs against a faked clock.
      jest.useFakeTimers();
      try {
        pollPluginWebhookRoutes();
        jest.advanceTimersByTime(1);
      } finally {
        jest.useRealTimers();
      }
      unwatch();
      return settles - baseline;
    };

    register({ path: PATH, type: "telegram" });
    expect(
      await pollSettles(() => {
        expect(unregister({ path: PATH })).toEqual({ removed: true });
      }),
    ).toBe(0);

    const claimed = "/webhooks/plugins/meeting-bot/realtime";
    register({ path: claimed, type: "plugin_meeting-bot_realtime_ab12cd34" });
    expect(
      await pollSettles(() => {
        expect(unregister({ path: claimed })).toEqual({ removed: true });
      }),
    ).toBeGreaterThan(0);
  });

  it("still revokes and lists", () => {
    register({ path: PATH, type: "telegram" });

    expect(list()).toEqual({
      routes: [expect.objectContaining({ path: PATH })],
    });
    expect(unregister({ path: PATH })).toEqual({ removed: true });
    expect(list()).toEqual({ routes: [] });
  });
});
