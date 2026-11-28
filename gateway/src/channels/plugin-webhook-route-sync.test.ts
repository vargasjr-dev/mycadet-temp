import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
} from "bun:test";

import "../__tests__/test-preload.js";
import {
  getGatewayDb,
  initGatewayDb,
  resetGatewayDb,
} from "../db/connection.js";
import { pluginIngressApprovals, webhookIngressRoutes } from "../db/schema.js";
import { listWebhookIngressRoutes } from "../db/webhook-ingress-route-store.js";
import { refreshCachedPluginIngress } from "./plugin-ingress-approvals.js";
import { PLUGIN_INGRESS_MANIFEST_RELPATH } from "./plugin-ingress.js";

// The watcher and reconcile run exactly as imported — no options to fake —
// with two dependency-edge exceptions: the store mock below counts settles
// and can fail one on demand, and discovery is pointed at a scratch
// workspace through CADET_WORKSPACE_DIR (the cache reads it per scan, and
// the poll re-reads it on demand). Everything else, including the cache's
// change notifications, is the real thing.
const actualStore = await import("../db/webhook-ingress-route-store.js");
// Snapshot the function before the mock below patches the module's live
// namespace, so the wrapper's call-through reaches the real store.
const actualReconcileStore = actualStore.reconcilePluginWebhookIngressRoutes;

let settles = 0;
let failNextSettle = false;

mock.module("../db/webhook-ingress-route-store.js", () => ({
  ...actualStore,
  reconcilePluginWebhookIngressRoutes: () => {
    settles += 1;
    if (failNextSettle) {
      failNextSettle = false;
      throw new Error("transient");
    }
    return actualReconcileStore();
  },
}));

const {
  pollPluginWebhookRoutes,
  reconcilePluginWebhookRoutes,
  startPluginIngressWebhookRouteWatcher,
} = await import("./plugin-webhook-route-sync.js");

const created: string[] = [];
const ambientWorkspaceDir = process.env.CADET_WORKSPACE_DIR;
let workspaceDir = "";
let unwatch: (() => void) | undefined;

const CADET_ROUTE = {
  path: "platform",
  kind: "http" as const,
  signer: "cadet" as const,
  handshake: "signed-headers" as const,
  description: "platform callback",
};

function writePlugin(plugin: string, routes: unknown = [CADET_ROUTE]): void {
  const pluginDir = join(workspaceDir, "plugins", plugin);
  mkdirSync(join(pluginDir, "channels"), { recursive: true });
  writeFileSync(
    join(pluginDir, "package.json"),
    JSON.stringify({ name: plugin }),
  );
  writeFileSync(
    join(pluginDir, PLUGIN_INGRESS_MANIFEST_RELPATH),
    JSON.stringify({ routes }),
  );
}

/**
 * Run `run` — which arms the sync module's zero-delay settle timer — inside a
 * faked clock, then advance over the timer so the settle happens. The fake
 * window opens and closes inside this call: bun's fake clock leaks across
 * test files in one process when a suite holds it open, so no test ever
 * straddles one.
 */
const flushSettle = (run: () => void): void => {
  jest.useFakeTimers();
  try {
    run();
    jest.advanceTimersByTime(1);
  } finally {
    jest.useRealTimers();
  }
};

beforeEach(async () => {
  resetGatewayDb();
  await initGatewayDb();
  getGatewayDb().delete(pluginIngressApprovals).run();
  getGatewayDb().delete(webhookIngressRoutes).run();

  workspaceDir = mkdtempSync(join(tmpdir(), "plugin-route-sync-"));
  created.push(workspaceDir);
  process.env.CADET_WORKSPACE_DIR = workspaceDir;
  // The shared cache's fingerprint outlives the last test: re-read the fresh
  // workspace once with nothing subscribed, so the settles below are this
  // test's and not the previous test's leftovers.
  refreshCachedPluginIngress();
  settles = 0;
  failNextSettle = false;
});

afterEach(() => {
  unwatch?.();
  unwatch = undefined;
  resetGatewayDb();
  if (ambientWorkspaceDir === undefined) {
    delete process.env.CADET_WORKSPACE_DIR;
  } else {
    process.env.CADET_WORKSPACE_DIR = ambientWorkspaceDir;
  }
  while (created.length > 0) {
    const dir = created.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("pollPluginWebhookRoutes", () => {
  it("claims a route a plugin installed while the gateway runs", () => {
    // A `signer: "cadet"` route is served without a guardian decision, so no
    // approval or revocation is coming to settle the registry for it. The
    // tick is what notices the install: a route the registry does not carry
    // yet draws no request, so nothing else reads the workspace.
    unwatch = startPluginIngressWebhookRouteWatcher();
    expect(listWebhookIngressRoutes()).toEqual([]);

    writePlugin("meeting-bot");
    flushSettle(pollPluginWebhookRoutes);

    expect(
      listWebhookIngressRoutes()
        .map((r) => r.path)
        .sort(),
    ).toEqual([
      "/webhooks/plugins/meeting-bot/platform",
      "/webhooks/plugins/meeting-bot/platform/",
    ]);
  });

  it("releases the routes of a plugin uninstalled while the gateway runs", () => {
    // The registry starts from a reconcile (its only writer), then watches.
    writePlugin("meeting-bot");
    refreshCachedPluginIngress();
    expect(reconcilePluginWebhookRoutes()).toBe(true);
    expect(listWebhookIngressRoutes()).toHaveLength(2);

    unwatch = startPluginIngressWebhookRouteWatcher();
    rmSync(join(workspaceDir, "plugins", "meeting-bot"), {
      recursive: true,
      force: true,
    });
    flushSettle(pollPluginWebhookRoutes);

    expect(listWebhookIngressRoutes()).toEqual([]);
  });

  it("settles a burst of notifications once", () => {
    unwatch = startPluginIngressWebhookRouteWatcher();
    const baseline = settles;

    // Both ticks run inside one fake window so the second sees the settle the
    // first armed and coalesces it.
    flushSettle(() => {
      writePlugin("meeting-bot");
      pollPluginWebhookRoutes();
      writePlugin("notes");
      pollPluginWebhookRoutes();
    });

    expect(settles - baseline).toBe(1);
    expect(listWebhookIngressRoutes()).toHaveLength(4);
  });

  it("retries a failed settle on the next poll tick", () => {
    // The cache commits its fingerprint before the settle runs, so without a
    // retained retry a reconcile that failed once would stay stale until the
    // next declaration change or restart.
    unwatch = startPluginIngressWebhookRouteWatcher();

    failNextSettle = true;
    writePlugin("meeting-bot");
    flushSettle(pollPluginWebhookRoutes);
    expect(listWebhookIngressRoutes()).toEqual([]);

    flushSettle(pollPluginWebhookRoutes);
    expect(listWebhookIngressRoutes()).toHaveLength(2);
  });

  it("retries a settle that failed outside the watcher", () => {
    // An approval handler reconciles directly after persisting the grant. If
    // that settle fails, the poll owns the retry even though no declaration
    // change ever reaches the watcher.
    unwatch = startPluginIngressWebhookRouteWatcher();
    expect(listWebhookIngressRoutes()).toEqual([]);

    writePlugin("meeting-bot");
    failNextSettle = true;
    expect(reconcilePluginWebhookRoutes()).toBe(false);
    expect(listWebhookIngressRoutes()).toEqual([]);

    flushSettle(pollPluginWebhookRoutes);
    expect(listWebhookIngressRoutes()).toHaveLength(2);
  });

  it("stops reconciling once unsubscribed", () => {
    unwatch = startPluginIngressWebhookRouteWatcher();
    unwatch();
    unwatch = undefined;
    // The watcher reconciles once at startup; measure only what a change
    // could do from here.
    const baseline = settles;

    writePlugin("meeting-bot");
    flushSettle(() => {
      pollPluginWebhookRoutes();
      pollPluginWebhookRoutes();
    });

    expect(settles - baseline).toBe(0);
    expect(listWebhookIngressRoutes()).toEqual([]);
  });
});
