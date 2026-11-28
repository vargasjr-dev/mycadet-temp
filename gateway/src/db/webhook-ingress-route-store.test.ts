/**
 * The registry decides which webhook paths this assistant answers at all, so
 * what it stores has to survive a byte-for-byte comparison later: nothing that
 * a URL parser would rewrite, nothing that escapes the webhook namespace, and
 * no second opinion about a path already claimed.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";

import "../__tests__/test-preload.js";
import {
  PLUGIN_INGRESS_MANIFEST_RELPATH,
  pluginWebhookPath,
} from "../channels/plugin-ingress.js";
import { refreshCachedPluginIngress } from "../channels/plugin-ingress-approvals.js";
import { MAX_WEBHOOK_INGRESS_PATH_LENGTH } from "../tunnel/path-utils.js";
import { getGatewayDb, initGatewayDb, resetGatewayDb } from "./connection.js";
import { webhookIngressRoutes } from "./schema.js";
import {
  hasWebhookIngressRoute,
  listWebhookIngressRoutes,
  onWebhookIngressRoutesChanged,
  PLUGIN_WEBHOOK_ROUTE_TYPE,
  reconcilePluginWebhookIngressRoutes,
  registerWebhookIngressRoute,
  unregisterWebhookIngressRoute,
} from "./webhook-ingress-route-store.js";

const PATH = "/webhooks/telegram";

const created: string[] = [];
const ambientWorkspaceDir = process.env.CADET_WORKSPACE_DIR;
// Each test's fake clock starts a month after the last one's: useFakeTimers
// resets the clock to the real present, which would otherwise sit before the
// shared ingress cache's last read and serve the previous test's snapshot.
let clockBase = Date.now();
let workspaceDir = "";

// A cadet-signed route needs no approval, so the reconciles below are driven
// by declarations alone.
const ROUTE = {
  path: "realtime",
  kind: "websocket" as const,
  signer: "cadet" as const,
  handshake: "signed-headers" as const,
  description: "events",
};

function writePlugin(plugin: string, routes: unknown = [ROUTE]): void {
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

/** Re-read discovery, then settle the registry against it. */
function settle(): ReturnType<typeof reconcilePluginWebhookIngressRoutes> {
  refreshCachedPluginIngress();
  return reconcilePluginWebhookIngressRoutes();
}

/** Write a row straight to the table, past what the register function accepts. */
function persistRow(path: string, type: string, source: string): void {
  const now = Date.now();
  getGatewayDb()
    .insert(webhookIngressRoutes)
    .values({
      path,
      type,
      source,
      match: "exact",
      createdAt: now,
      lastRegisteredAt: now,
    })
    .run();
}

beforeAll(async () => {
  resetGatewayDb();
  await initGatewayDb();
});

afterAll(() => {
  resetGatewayDb();
});

beforeEach(() => {
  getGatewayDb().delete(webhookIngressRoutes).run();

  workspaceDir = mkdtempSync(join(tmpdir(), "webhook-ingress-route-store-"));
  created.push(workspaceDir);
  process.env.CADET_WORKSPACE_DIR = workspaceDir;
  // The shared cache's fingerprint outlives the last test: re-read the fresh
  // workspace once, so the reconciles below settle this test's declarations
  // and not the previous test's leftovers.
  refreshCachedPluginIngress();
});

afterAll(() => {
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

describe("registerWebhookIngressRoute", () => {
  it("round-trips a route through the database", () => {
    registerWebhookIngressRoute({
      path: PATH,
      type: "telegram",
      source: "bot-1",
    });

    expect(listWebhookIngressRoutes()).toEqual([
      {
        path: PATH,
        type: "telegram",
        source: "bot-1",
        match: "exact",
        createdAt: expect.any(Number),
        lastRegisteredAt: expect.any(Number),
      },
    ]);
  });

  it("defaults an unattributed route's source to null", () => {
    registerWebhookIngressRoute({ path: PATH, type: "telegram" });

    expect(listWebhookIngressRoutes()[0]?.source).toBeNull();
  });

  it("keeps one row per path however often it is registered", () => {
    registerWebhookIngressRoute({ path: PATH, type: "telegram" });
    registerWebhookIngressRoute({ path: PATH, type: "telegram" });
    registerWebhookIngressRoute({ path: PATH, type: "telegram" });

    expect(listWebhookIngressRoutes()).toHaveLength(1);
  });

  it("refreshes the registration time and preserves the creation time", () => {
    const created = registerWebhookIngressRoute({
      path: PATH,
      type: "telegram",
    });
    // Age the row so the refresh is visible regardless of clock resolution.
    getGatewayDb()
      .update(webhookIngressRoutes)
      .set({ lastRegisteredAt: created.lastRegisteredAt - 60_000 })
      .where(eq(webhookIngressRoutes.path, PATH))
      .run();

    registerWebhookIngressRoute({ path: PATH, type: "telegram" });

    const [row] = listWebhookIngressRoutes();
    expect(row?.createdAt).toBe(created.createdAt);
    expect(row?.lastRegisteredAt).toBeGreaterThan(created.createdAt - 60_000);
  });

  it("lets a re-registration move the route's owner", () => {
    registerWebhookIngressRoute({ path: PATH, type: "telegram", source: "a" });
    registerWebhookIngressRoute({ path: PATH, type: "telegram", source: "b" });

    expect(listWebhookIngressRoutes()[0]?.source).toBe("b");
  });

  it("accepts paths whose segments are opaque strings", () => {
    // The registry never interprets what is after `/webhooks/`; a plugin id
    // carrying dots or dashes is a name, not a traversal.
    for (const path of [
      "/webhooks/plugins/a.b/hook",
      "/webhooks/plugins/foo..bar/hook",
      "/webhooks/twilio/sms-inbound",
      `/webhooks/${"x".repeat(500)}`,
    ]) {
      expect(() =>
        registerWebhookIngressRoute({ path, type: "twilio" }),
      ).not.toThrow();
      expect(hasWebhookIngressRoute(path)).toBe(true);
    }
  });

  it("refuses anything outside the webhook namespace", () => {
    for (const path of [
      "/v1/audio/stream",
      "/hooks/telegram",
      "webhooks/telegram",
      "//webhooks/telegram",
      "/webhooks",
      "",
      "https://evil.example/webhooks/telegram",
    ]) {
      expect(() =>
        registerWebhookIngressRoute({ path, type: "telegram" }),
      ).toThrow();
    }
  });

  it("refuses paths that would not survive a byte-for-byte comparison", () => {
    for (const path of [
      "/webhooks/../admin",
      "/webhooks/../v1/guardian/init",
      "/webhooks/a/../../etc",
      "/webhooks/..%2fadmin",
      "/webhooks/%2e%2e/admin",
      "/webhooks/telegram?token=x",
      "/webhooks/telegram#frag",
      "/webhooks/telegram\\..\\etc",
      "/webhooks/foo%5c..%5cadmin",
      "/webhooks/foo%5Cbar",
      "/webhooks/tele gram",
      "/webhooks/telegram\n",
      "/webhooks/tele\tgram",
      `/webhooks/${"x".repeat(600)}`,
    ]) {
      expect(() =>
        registerWebhookIngressRoute({ path, type: "telegram" }),
      ).toThrow();
    }
    expect(listWebhookIngressRoutes()).toEqual([]);
  });

  it("refuses the type the plugin reconcile owns", () => {
    // A row of this type is the reconcile's to keep or remove, so a claim
    // accepted here would be reaped the moment no plugin declares its path.
    expect(() =>
      registerWebhookIngressRoute({
        path: PATH,
        type: PLUGIN_WEBHOOK_ROUTE_TYPE,
        source: "meeting-bot",
      }),
    ).toThrow(/reserved/);
    expect(listWebhookIngressRoutes()).toEqual([]);
  });
});

describe("unregisterWebhookIngressRoute", () => {
  it("removes the route and reports that it existed", () => {
    registerWebhookIngressRoute({ path: PATH, type: "telegram" });

    expect(unregisterWebhookIngressRoute(PATH)).toBe(true);
    expect(listWebhookIngressRoutes()).toEqual([]);
  });

  it("reports a path it never held", () => {
    expect(unregisterWebhookIngressRoute(PATH)).toBe(false);
  });
});

describe("reconcilePluginWebhookIngressRoutes", () => {
  // The reconcile takes no arguments: it settles against what the shared
  // ingress cache would serve, so each test shapes that set by declaring
  // plugins in its scratch workspace and letting the reconcile read them.
  const REALTIME = "/webhooks/plugins/meeting-bot/realtime";
  const EVENTS = "/webhooks/plugins/meeting-bot/events";
  const NOTES = "/webhooks/plugins/notes/realtime";

  function paths(): string[] {
    return listWebhookIngressRoutes()
      .map((r) => r.path)
      .sort();
  }

  it("leaves a row of another type at a desired path with its owner", () => {
    // The daemon claims plugin webhook paths under its own per-route types.
    // Such a row already admits the path, so the reconcile neither rewrites
    // its ownership nor removes it when the path leaves the servable set.
    registerWebhookIngressRoute({
      path: REALTIME,
      type: "plugin_meeting-bot_realtime_ab12cd34",
      source: "meeting-bot",
    });
    writePlugin("meeting-bot");

    // The daemon's row covers the canonical spelling, so the reconcile only
    // adds the trailing-slash one, and only the plugin-typed row leaves with
    // the declaration.
    const first = settle();
    expect(first.added).toEqual([`${REALTIME}/`]);
    expect(first.removed).toEqual([]);

    rmSync(join(workspaceDir, "plugins", "meeting-bot"), {
      recursive: true,
      force: true,
    });
    const second = settle();
    expect(second.removed).toEqual([`${REALTIME}/`]);
    expect(listWebhookIngressRoutes().map((r) => [r.path, r.type])).toEqual([
      [REALTIME, "plugin_meeting-bot_realtime_ab12cd34"],
    ]);
  });

  it("claims every path in the set, attributed to its plugin", () => {
    // The empty-registry case is the one that matters: a persisted grant holds
    // no row of its own, so a reconcile is what populates the registry from it.
    writePlugin("meeting-bot");
    writePlugin("notes");

    const { added, removed } = settle();

    expect(added.sort()).toEqual(
      [REALTIME, `${REALTIME}/`, NOTES, `${NOTES}/`].sort(),
    );
    expect(removed).toEqual([]);
    expect(
      listWebhookIngressRoutes()
        .map((r) => [r.path, r.type, r.source])
        .sort(),
    ).toEqual([
      [REALTIME, "plugin", "meeting-bot"],
      [`${REALTIME}/`, "plugin", "meeting-bot"],
      [NOTES, "plugin", "notes"],
      [`${NOTES}/`, "plugin", "notes"],
    ]);
  });

  it("drops a plugin path that is no longer servable and keeps the rest", () => {
    writePlugin("meeting-bot", [ROUTE, { ...ROUTE, path: "events" }]);
    settle();

    // What a partial revocation looks like from here: the source still holds
    // one path, so the row for the other has to go and this one has to stay.
    writePlugin("meeting-bot", [ROUTE]);
    const { added, removed } = settle();

    expect(added).toEqual([]);
    expect(removed.sort()).toEqual([EVENTS, `${EVENTS}/`].sort());
    expect(paths()).toEqual([REALTIME, `${REALTIME}/`]);
  });

  it("drops every plugin path when nothing is servable", () => {
    writePlugin("meeting-bot");
    writePlugin("notes");
    settle();

    rmSync(join(workspaceDir, "plugins"), { recursive: true, force: true });

    expect(settle().removed.sort()).toEqual(
      [NOTES, `${NOTES}/`, REALTIME, `${REALTIME}/`].sort(),
    );
    expect(listWebhookIngressRoutes()).toEqual([]);
  });

  it("leaves rows another subsystem registered alone", () => {
    // Same source name, different type. A plugin reconcile has no say over a
    // claim it did not make.
    registerWebhookIngressRoute({
      path: PATH,
      type: "telegram",
      source: "meeting-bot",
    });

    settle();

    expect(listWebhookIngressRoutes().map((r) => r.type)).toEqual(["telegram"]);
  });

  it("keeps the original claim time when a path stays servable", () => {
    writePlugin("meeting-bot");
    settle();
    const createdAt = listWebhookIngressRoutes()[0]?.createdAt;

    writePlugin("notes");
    settle();

    expect(
      listWebhookIngressRoutes().find((r) => r.path === REALTIME)?.createdAt,
    ).toBe(createdAt);
  });

  it("fires the change listener once for the whole reconcile", () => {
    writePlugin("meeting-bot", [{ ...ROUTE, path: "events" }]);
    settle();

    let fired = 0;
    const unsubscribe = onWebhookIngressRoutesChanged(() => {
      fired += 1;
    });

    // One addition and one removal in the same pass: subscribers re-advertise
    // the whole path set, so they only ever need telling once.
    writePlugin("meeting-bot");
    settle();
    expect(fired).toBe(1);

    unsubscribe();
  });

  it("stays quiet when the registry already matches", () => {
    writePlugin("meeting-bot");
    settle();

    let fired = 0;
    const unsubscribe = onWebhookIngressRoutesChanged(() => {
      fired += 1;
    });

    const { added, removed } = settle();

    expect(added).toEqual([]);
    expect(removed).toEqual([]);
    expect(fired).toBe(0);

    unsubscribe();
  });

  it("stores both spellings of a composition at the registry's bound", () => {
    // The budget is shared between the plugin name and the declared path, so
    // whichever half spends it, a composition discovery accepted registers.
    for (const [plugin, routePath] of [
      ["p".repeat(255), "x".repeat(237)],
      ["p", "x".repeat(491)],
    ] as const) {
      const path = pluginWebhookPath(plugin, routePath);
      expect(`${path}/`).toHaveLength(MAX_WEBHOOK_INGRESS_PATH_LENGTH);

      writePlugin(plugin, [{ ...ROUTE, path: routePath }]);
      const { added, rejected } = settle();

      expect(rejected).toEqual([]);
      expect(added.sort()).toEqual([path, `${path}/`].sort());
    }
  });

  it("leaves a plugin-typed row outside the plugin namespace alone", () => {
    // A row the public IPC persisted under this type sits outside the
    // namespace the reconcile owns, so it is not the reconcile's to reap.
    writePlugin("meeting-bot");
    settle();
    persistRow("/webhooks/plugin", PLUGIN_WEBHOOK_ROUTE_TYPE, "acme");

    rmSync(join(workspaceDir, "plugins", "meeting-bot"), {
      recursive: true,
      force: true,
    });
    const { removed } = settle();

    // The namespace rows still follow what plugins declare; the other stays.
    expect(removed.sort()).toEqual([REALTIME, `${REALTIME}/`].sort());
    expect(paths()).toEqual(["/webhooks/plugin"]);
  });
});

describe("hasWebhookIngressRoute", () => {
  it("answers only for the exact path", () => {
    registerWebhookIngressRoute({ path: PATH, type: "telegram" });

    expect(hasWebhookIngressRoute(PATH)).toBe(true);
    expect(hasWebhookIngressRoute("/webhooks/telegram/extra")).toBe(false);
    expect(hasWebhookIngressRoute("/webhooks/teleg")).toBe(false);
    expect(hasWebhookIngressRoute("/webhooks/twilio")).toBe(false);
  });
});

describe("onWebhookIngressRoutesChanged", () => {
  it("fires when the set of routes changes", () => {
    let fired = 0;
    const unsubscribe = onWebhookIngressRoutesChanged(() => {
      fired += 1;
    });

    registerWebhookIngressRoute({ path: PATH, type: "telegram" });
    expect(fired).toBe(1);

    unregisterWebhookIngressRoute(PATH);
    expect(fired).toBe(2);

    unsubscribe();
  });

  it("stays quiet when a re-registration changes nothing", () => {
    registerWebhookIngressRoute({ path: PATH, type: "telegram", source: "a" });

    let fired = 0;
    const unsubscribe = onWebhookIngressRoutesChanged(() => {
      fired += 1;
    });

    registerWebhookIngressRoute({ path: PATH, type: "telegram", source: "a" });
    expect(fired).toBe(0);

    registerWebhookIngressRoute({ path: PATH, type: "telegram", source: "b" });
    expect(fired).toBe(1);

    unsubscribe();
  });

  it("stays quiet when a removal finds nothing and after unsubscribing", () => {
    let fired = 0;
    const unsubscribe = onWebhookIngressRoutesChanged(() => {
      fired += 1;
    });

    unregisterWebhookIngressRoute(PATH);
    expect(fired).toBe(0);

    unsubscribe();
    registerWebhookIngressRoute({ path: PATH, type: "telegram" });
    expect(fired).toBe(0);
  });
});
