import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

import "../__tests__/test-preload.js";
import {
  getGatewayDb,
  initGatewayDb,
  resetGatewayDb,
} from "../db/connection.js";
import { pluginIngressApprovals, webhookIngressRoutes } from "../db/schema.js";
import { listWebhookIngressRoutes } from "../db/webhook-ingress-route-store.js";
import {
  PLUGIN_INGRESS_MANIFEST_RELPATH,
  PluginIngressCache,
} from "./plugin-ingress.js";

// The watcher and reconcile run exactly as imported — no options to fake — so
// the module mocks below only redirect the cache plumbing they bind to: the
// shared ingress cache becomes a per-test fixture cache (zero TTL, scratch
// workspace) and the store's settle is wrapped to count settles and fail one
// on demand.
const actualApprovals = await import("./plugin-ingress-approvals.js");
const actualStore = await import("../db/webhook-ingress-route-store.js");
// Snapshot the function before the mock below patches the module's live
// namespace, so the wrapper's call-through reaches the real store.
const actualReconcileStore = actualStore.reconcilePluginWebhookIngressRoutes;

let fixtureCache = new PluginIngressCache({ workspaceDir: "", ttlMs: 0 });
let settles = 0;
let failNextSettle = false;

mock.module("./plugin-ingress-approvals.js", () => ({
  ...actualApprovals,
  resolveCachedPluginIngress: () => {
    // The fixture cache is the notification source: its gets re-scan the
    // scratch workspace and fire on fingerprint changes. The resolution
    // itself comes from the real resolver against the same workspace.
    fixtureCache.get();
    return actualApprovals.resolvePluginIngress({ workspaceDir });
  },
  subscribeToPluginIngressChanges: (cb: () => void) =>
    fixtureCache.onChange(cb),
}));
mock.module("../db/webhook-ingress-route-store.js", () => ({
  ...actualStore,
  reconcilePluginWebhookIngressRoutes: (
    ...args: Parameters<typeof actualStore.reconcilePluginWebhookIngressRoutes>
  ) => {
    settles += 1;
    if (failNextSettle) {
      failNextSettle = false;
      throw new Error("transient");
    }
    return actualReconcileStore(...args);
  },
}));

const { reconcilePluginWebhookRoutes, startPluginIngressWebhookRouteWatcher } =
  await import("./plugin-webhook-route-sync.js");

const created: string[] = [];
let workspaceDir = "";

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

/** Let the deferred reconcile run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

beforeEach(async () => {
  resetGatewayDb();
  await initGatewayDb();
  getGatewayDb().delete(pluginIngressApprovals).run();
  getGatewayDb().delete(webhookIngressRoutes).run();

  workspaceDir = mkdtempSync(join(tmpdir(), "plugin-route-sync-"));
  created.push(workspaceDir);
  fixtureCache = new PluginIngressCache({ workspaceDir, ttlMs: 0 });
  settles = 0;
  failNextSettle = false;
});

afterEach(() => {
  resetGatewayDb();
  while (created.length > 0) {
    const dir = created.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("startPluginIngressWebhookRouteWatcher", () => {
  it("claims a route a plugin installed while the gateway runs", async () => {
    // A `signer: "cadet"` route is served without a guardian decision, so no
    // approval or revocation is coming to settle the registry for it.
    const unwatch = startPluginIngressWebhookRouteWatcher();
    fixtureCache.get();
    await settle();
    expect(listWebhookIngressRoutes()).toEqual([]);

    writePlugin("meeting-bot");
    fixtureCache.get();
    await settle();

    expect(
      listWebhookIngressRoutes()
        .map((r) => r.path)
        .sort(),
    ).toEqual([
      "/webhooks/plugins/meeting-bot/platform",
      "/webhooks/plugins/meeting-bot/platform/",
    ]);
    unwatch();
  });

  it("releases the routes of a plugin uninstalled while the gateway runs", async () => {
    writePlugin("meeting-bot");
    reconcilePluginWebhookRoutes();
    expect(listWebhookIngressRoutes()).toHaveLength(2);

    const unwatch = startPluginIngressWebhookRouteWatcher();
    fixtureCache.get();
    rmSync(join(workspaceDir, "plugins", "meeting-bot"), {
      recursive: true,
      force: true,
    });
    fixtureCache.get();
    await settle();

    expect(listWebhookIngressRoutes()).toEqual([]);
    unwatch();
  });

  it("re-reads discovery on a timer, since an unclaimed route draws no request", async () => {
    const unwatch = startPluginIngressWebhookRouteWatcher(5);

    writePlugin("meeting-bot");
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(listWebhookIngressRoutes()).toHaveLength(2);
    unwatch();
  });

  it("settles a burst of changes once", async () => {
    const unwatch = startPluginIngressWebhookRouteWatcher();
    await settle();
    const baseline = settles;

    writePlugin("meeting-bot");
    fixtureCache.get();
    writePlugin("notes");
    fixtureCache.get();
    await settle();

    expect(settles - baseline).toBe(1);
    expect(listWebhookIngressRoutes()).toHaveLength(4);
    unwatch();
  });

  it("retries a failed settle on the next poll tick", async () => {
    // The cache commits its fingerprint before the settle runs, so without a
    // retained retry a reconcile that failed once would stay stale until the
    // next declaration change or restart.
    const unwatch = startPluginIngressWebhookRouteWatcher(10);
    await settle();

    failNextSettle = true;
    writePlugin("meeting-bot");
    fixtureCache.get();
    await settle();
    expect(listWebhookIngressRoutes()).toEqual([]);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(listWebhookIngressRoutes()).toHaveLength(2);
    unwatch();
  });

  it("retries a settle that failed outside the watcher", async () => {
    // An approval handler reconciles directly after persisting the grant. If
    // that settle fails, the poll owns the retry even though no declaration
    // change ever reaches the watcher.
    const unwatch = startPluginIngressWebhookRouteWatcher(10);
    await settle();
    expect(listWebhookIngressRoutes()).toEqual([]);

    writePlugin("meeting-bot");
    failNextSettle = true;
    expect(reconcilePluginWebhookRoutes()).toBe(false);
    expect(listWebhookIngressRoutes()).toEqual([]);

    await new Promise((r) => setTimeout(r, 30));
    expect(listWebhookIngressRoutes()).toHaveLength(2);
    unwatch();
  });

  it("stops reconciling once unsubscribed", async () => {
    const unwatch = startPluginIngressWebhookRouteWatcher();
    await settle();
    unwatch();

    writePlugin("meeting-bot");
    fixtureCache.get();
    await settle();

    expect(listWebhookIngressRoutes()).toEqual([]);
  });
});
