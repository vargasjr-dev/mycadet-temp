import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { AssistantConfigSchema } from "../config/schema.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { getConfig } from "../config/loader.js";
import type { MemoryCleanupConfig } from "../config/schemas/memory-lifecycle.js";
import { cleanupSettingsChanged } from "./config-watcher.js";

// ---------------------------------------------------------------------------
// Temp directory scaffold
// ---------------------------------------------------------------------------

const WORKSPACE_DIR = process.env.CADET_WORKSPACE_DIR!;

// ---------------------------------------------------------------------------
// Mock platform paths
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Capture fs.watch and fs.watchFile calls so we can simulate file system
// events deterministically. Bun's libuv-based fs.watchFile is too unreliable
// on Linux CI to test against directly: first-poll latency is ~5s and
// back-to-back changes to different files frequently miss events. Driving
// the captured listener bypasses libuv entirely while still exercising the
// real ConfigWatcher dispatch logic.
// ---------------------------------------------------------------------------

type WatchCallback = (eventType: string, filename: string | null) => void;
type WatchFileListener = (
  curr: { ino: number; mtimeMs: number },
  prev: { ino: number; mtimeMs: number },
) => void;

interface CapturedWatcher {
  dir: string;
  callback: WatchCallback;
  options?: { recursive?: boolean };
}

interface CapturedFileWatch {
  filePath: string;
  listener: WatchFileListener;
}

const capturedWatchers: CapturedWatcher[] = [];
const capturedFileWatches: CapturedFileWatch[] = [];

const fakeWatcher = {
  close: () => {},
  on: (_event: string, _handler: (...args: unknown[]) => void) => fakeWatcher,
};

mock.module("node:fs", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const actual = require("node:fs");
  return {
    ...actual,
    watch: (
      dir: string,
      optionsOrCallback: { recursive?: boolean } | WatchCallback,
      callback?: WatchCallback,
    ) => {
      if (typeof optionsOrCallback === "function") {
        capturedWatchers.push({ dir, callback: optionsOrCallback });
      } else {
        if (!callback) {
          throw new Error("Expected a watch callback");
        }
        capturedWatchers.push({ dir, callback, options: optionsOrCallback });
      }
      return fakeWatcher;
    },
    watchFile: (
      filePath: string,
      optionsOrListener:
        | { persistent?: boolean; interval?: number }
        | WatchFileListener,
      listener?: WatchFileListener,
    ) => {
      const callback =
        typeof optionsOrListener === "function" ? optionsOrListener : listener;
      if (!callback) {
        throw new Error("Expected a watchFile listener");
      }
      capturedFileWatches.push({ filePath, listener: callback });
    },
    unwatchFile: (filePath: string) => {
      const idx = capturedFileWatches.findIndex((w) => w.filePath === filePath);
      if (idx !== -1) {
        capturedFileWatches.splice(idx, 1);
      }
    },
  };
});

// Mock dependencies that ConfigWatcher imports. The real config loader is
// used — nothing here depends on non-default config values.
mock.module("../persistence/embeddings/embedding-backend.js", () => ({
  clearEmbeddingBackendCache: () => {},
}));

mock.module("../providers/registry.js", () => ({
  getProvider: () => undefined,
  listProviders: () => [],
  getProviderRoutingSource: () => undefined,
  initializeProviders: async () => {},
  // Required by `providers/inference/connections.ts` and
  // `providers/connection-resolution.ts`, both loaded transitively when
  // ConfigWatcher's deps resolve. Without these, the import chain throws
  // "Export named '...' not found in module 'registry.ts'".
  clearConnectionProviderCache: () => {},
  resolveProviderFromConnection: async () => null,
}));

let mcpReloadCallCount = 0;
mock.module("./mcp-reload-service.js", () => ({
  reloadMcpServers: async () => {
    mcpReloadCallCount += 1;
  },
}));


mock.module("../signals/user-message.js", () => ({
  handleUserMessageSignal: async () => {},
}));


// The watcher reacts to file changes by calling these directly; capture the
// reaction counts so tests can assert dispatch without driving real eviction
// or client broadcasts.
let evictCallCount = 0;
let identityCallCount = 0;
let themeCallCount = 0;

mock.module("./conversation-store.js", () => ({
  evictConversationsForReload: () => {
    evictCallCount++;
  },
}));

mock.module("../runtime/sync/resource-sync-events.js", () => ({
  publishIdentityChanged: () => {
    identityCallCount++;
  },
  publishConfigChanged: () => {},
  publishSoundsConfigUpdated: () => {},
  publishAvatarChanged: () => {},
  publishWorkspaceThemeChanged: () => {
    themeCallCount++;
  },
}));

mock.module("../cloud/sync-identity.js", () => ({
  syncIdentityNameToPlatform: () => {},
}));

// Import after mocks are set up
const { ConfigWatcher } = await import("./config-watcher.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TEST_DEBOUNCE_MS = 10;
// Sleep budget to wait out the debouncer + any async handler work.
const WAIT_MS = TEST_DEBOUNCE_MS + 50;

function findWatcher(path: string): CapturedWatcher | undefined {
  return capturedWatchers.find((w) => w.dir === path);
}

function findFileWatch(filePath: string): CapturedFileWatch | undefined {
  return capturedFileWatches.find((w) => w.filePath === filePath);
}

const WORKSPACE_FILES = new Set([
  "config.json",
  "mcp.json",
  "SOUL.md",
  "IDENTITY.md",
  "ui/theme.json",
]);

// Each call advances the inode + mtime so the listener's early-return guard
// (curr.ino === prev.ino && curr.mtimeMs === prev.mtimeMs) doesn't fire.
let mtimeCounter = 1_000;
const inoMap = new Map<string, number>();

function nextStat(filePath: string): { ino: number; mtimeMs: number } {
  const ino = (inoMap.get(filePath) ?? 0) + 1;
  inoMap.set(filePath, ino);
  mtimeCounter += 1;
  return { ino, mtimeMs: mtimeCounter };
}

function simulateFileChange(dir: string, filename: string): void {
  if (dir === WORKSPACE_DIR && WORKSPACE_FILES.has(filename)) {
    const filePath = join(dir, filename);
    const fw = findFileWatch(filePath);
    if (!fw) {
      throw new Error(`No watchFile subscription for ${filePath}`);
    }
    const prev = {
      ino: inoMap.get(filePath) ?? 0,
      mtimeMs: mtimeCounter,
    };
    const curr = nextStat(filePath);
    fw.listener(curr, prev);
    return;
  }
  const dirWatcher = findWatcher(dir);
  if (!dirWatcher) {
    throw new Error(`No watcher found for directory ${dir}`);
  }
  dirWatcher.callback("change", filename);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeAll(() => {
  mkdirSync(WORKSPACE_DIR, { recursive: true });
});

let watcher: InstanceType<typeof ConfigWatcher>;

beforeEach(() => {
  capturedWatchers.length = 0;
  capturedFileWatches.length = 0;
  inoMap.clear();
  evictCallCount = 0;
  identityCallCount = 0;
  themeCallCount = 0;
  mcpReloadCallCount = 0;
  watcher = new ConfigWatcher(undefined, TEST_DEBOUNCE_MS);
});

afterEach(() => {
  watcher.stop();
});

describe("ConfigWatcher workspace file handlers", () => {
  test("SOUL.md change evicts conversations", async () => {
    watcher.start();
    simulateFileChange(WORKSPACE_DIR, "SOUL.md");
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(evictCallCount).toBe(1);
  });

  test("IDENTITY.md change evicts conversations", async () => {
    watcher.start();
    simulateFileChange(WORKSPACE_DIR, "IDENTITY.md");
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(evictCallCount).toBe(1);
  });

  test("IDENTITY.md change broadcasts the identity update", async () => {
    watcher.start();
    simulateFileChange(WORKSPACE_DIR, "IDENTITY.md");
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(identityCallCount).toBe(1);
  });

  test("unregistered workspace files are not subscribed (only the registered handler set is)", () => {
    watcher.start();
    // Per-file watching only registers config.json, mcp.json, SOUL.md,
    // IDENTITY.md, and ui/theme.json. The whole workspace dir must not
    // be watched either: that was the ENXIO-on-Unix-sockets bug.
    expect(findFileWatch(join(WORKSPACE_DIR, "OTHER.md"))).toBeUndefined();
    expect(findWatcher(WORKSPACE_DIR)).toBeUndefined();
  });

  test("ui/theme.json change publishes the workspace-theme invalidation", async () => {
    watcher.start();
    simulateFileChange(WORKSPACE_DIR, "ui/theme.json");
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(themeCallCount).toBe(1);
    expect(evictCallCount).toBe(0);
  });

  test("mcp.json change reloads MCP servers without evicting conversations", async () => {
    watcher.start();
    simulateFileChange(WORKSPACE_DIR, "mcp.json");
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(mcpReloadCallCount).toBe(1);
    expect(evictCallCount).toBe(0);
  });

  test("config.json change calls refreshConfigFromSources", async () => {
    let refreshCalled = false;
    watcher.refreshConfigFromSources = async () => {
      refreshCalled = true;
      return false;
    };
    watcher.start();
    simulateFileChange(WORKSPACE_DIR, "config.json");
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(refreshCalled).toBe(true);
    expect(evictCallCount).toBe(0);
  });

  test("config.json change evicts conversations when config actually changed", async () => {
    watcher.refreshConfigFromSources = async () => true;
    watcher.start();
    simulateFileChange(WORKSPACE_DIR, "config.json");
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(evictCallCount).toBe(1);
  });

  test("config.json change reloads MCP when tools.mcpGlobalMaxTools changes", async () => {
    watcher.initFingerprint(
      AssistantConfigSchema.parse({
        tools: { exclude: [], mcpGlobalMaxTools: 50 },
      }),
    );
    watcher.refreshConfigFromSources = async () => true;
    watcher.start();
    simulateFileChange(WORKSPACE_DIR, "config.json");
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(mcpReloadCallCount).toBe(1);
    expect(evictCallCount).toBe(1);
  });

  test("config.json change does not reload MCP when the global max is unchanged", async () => {
    watcher.initFingerprint(
      AssistantConfigSchema.parse({
        tools: { exclude: [] },
      }),
    );
    watcher.refreshConfigFromSources = async () => true;
    watcher.start();
    simulateFileChange(WORKSPACE_DIR, "config.json");
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(mcpReloadCallCount).toBe(0);
    expect(evictCallCount).toBe(1);
  });

  test("config.json change is suppressed when suppressConfigReload is true", async () => {
    let refreshCalled = false;
    watcher.refreshConfigFromSources = async () => {
      refreshCalled = true;
      return true;
    };
    watcher.suppressConfigReload = true;
    watcher.start();
    simulateFileChange(WORKSPACE_DIR, "config.json");
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(refreshCalled).toBe(false);
    expect(evictCallCount).toBe(0);
  });
});

describe("ConfigWatcher watcher lifecycle", () => {
  test("start does NOT subscribe to /workspace as a directory (regression: ENXIO on Unix sockets)", () => {
    watcher.start();
    expect(findWatcher(WORKSPACE_DIR)).toBeUndefined();
    // The per-file watchFile subscriptions are tracked separately from
    // capturedWatchers; assert the expected ones are present.
    expect(findFileWatch(join(WORKSPACE_DIR, "config.json"))).toBeDefined();
    expect(findFileWatch(join(WORKSPACE_DIR, "SOUL.md"))).toBeDefined();
    expect(findFileWatch(join(WORKSPACE_DIR, "IDENTITY.md"))).toBeDefined();
  });

  test("start does not watch the skills directory", () => {
    mkdirSync(join(WORKSPACE_DIR, "skills"), { recursive: true });
    watcher.start();
    expect(findWatcher(join(WORKSPACE_DIR, "skills"))).toBeUndefined();
  });

  test("stop cancels pending debounce work, no eviction fires after", async () => {
    watcher.start();
    simulateFileChange(WORKSPACE_DIR, "SOUL.md");
    watcher.stop();
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(evictCallCount).toBe(0);
  });

  test("multiple rapid changes to the same workspace file are coalesced to one eviction", async () => {
    watcher.start();
    simulateFileChange(WORKSPACE_DIR, "SOUL.md");
    simulateFileChange(WORKSPACE_DIR, "SOUL.md");
    simulateFileChange(WORKSPACE_DIR, "SOUL.md");
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(evictCallCount).toBe(1);
  });

  test("changes to different files each trigger their own handler", async () => {
    watcher.start();
    simulateFileChange(WORKSPACE_DIR, "SOUL.md");
    simulateFileChange(WORKSPACE_DIR, "IDENTITY.md");
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(evictCallCount).toBe(2);
  });
});

describe("ConfigWatcher per-file polling listener", () => {
  test("ino change is treated as a file change (atomic-rename shape)", async () => {
    // Simulates `writeFile(tmp) + rename(tmp, target)`: the inode at the
    // path is replaced. The listener should fire once per debounced window.
    watcher.refreshConfigFromSources = async () => true;
    watcher.start();
    const fw = findFileWatch(join(WORKSPACE_DIR, "config.json"));
    expect(fw).toBeDefined();
    fw!.listener({ ino: 2, mtimeMs: 1_001 }, { ino: 1, mtimeMs: 1_000 });
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(evictCallCount).toBe(1);
  });

  test("mtime change is treated as a file change (in-place edit)", async () => {
    watcher.refreshConfigFromSources = async () => true;
    watcher.start();
    const fw = findFileWatch(join(WORKSPACE_DIR, "config.json"));
    expect(fw).toBeDefined();
    // Same inode, different mtime — what an `echo >> file` produces.
    fw!.listener({ ino: 1, mtimeMs: 2_000 }, { ino: 1, mtimeMs: 1_000 });
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(evictCallCount).toBe(1);
  });

  test("identical curr/prev does NOT fire (the early-return guard)", async () => {
    // fs.watchFile sometimes invokes the listener with curr === prev
    // (e.g. on initial subscription); the watcher must not re-fire in that case.
    watcher.refreshConfigFromSources = async () => true;
    watcher.start();
    const fw = findFileWatch(join(WORKSPACE_DIR, "config.json"));
    expect(fw).toBeDefined();
    fw!.listener({ ino: 1, mtimeMs: 1_000 }, { ino: 1, mtimeMs: 1_000 });
    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(evictCallCount).toBe(0);
  });
});

describe("ConfigWatcher users directory watcher", () => {
  const USERS_DIR = join(WORKSPACE_DIR, "users");

  test("editing users/<slug>.md evicts conversations", async () => {
    watcher.start();
    simulateFileChange(USERS_DIR, "alice.md");

    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(evictCallCount).toBe(1);
  });

  test("non-.md files in users/ do NOT trigger eviction", async () => {
    watcher.start();
    simulateFileChange(USERS_DIR, "alice.json");
    simulateFileChange(USERS_DIR, "notes.txt");
    simulateFileChange(USERS_DIR, "README");

    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(evictCallCount).toBe(0);
  });

  test("null filename in users/ does not trigger eviction", async () => {
    watcher.start();
    const usersWatcher = findWatcher(USERS_DIR);
    expect(usersWatcher).toBeDefined();
    usersWatcher!.callback("change", null);

    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(evictCallCount).toBe(0);
  });

  test("multiple rapid changes to the same persona file are debounced", async () => {
    watcher.start();
    simulateFileChange(USERS_DIR, "bob.md");
    simulateFileChange(USERS_DIR, "bob.md");
    simulateFileChange(USERS_DIR, "bob.md");

    await new Promise((r) => setTimeout(r, WAIT_MS));
    expect(evictCallCount).toBe(1);
  });
});

describe("ConfigWatcher fingerprinting", () => {
  test("configFingerprint returns JSON string of config", () => {
    const config = AssistantConfigSchema.parse({});
    expect(watcher.configFingerprint(config)).toBe(JSON.stringify(config));
  });

  test("initFingerprint sets lastFingerprint", () => {
    const config = AssistantConfigSchema.parse({});
    watcher.initFingerprint(config);
    expect(watcher.lastFingerprint).toBe(JSON.stringify(config));
  });
});



/**
 * Regression test for Gap D: ConfigWatcher.refreshConfigFromSources must
 * reset the cleanup-scheduler throttle when memory.cleanup retention
 * settings change. Each cleanup job now runs on a cadence equal to its own
 * retention window, so without this reset a user flipping their retention
 * setting in the UI could wait out that entire window before the change
 * takes effect, because maybeEnqueueScheduledCleanupJobs (in jobs-worker)
 * skips a job while its throttle is still within its window.
 *
 * The shared throttle state lives in persistence/cleanup-schedule-state.ts so
 * that config-watcher can reset it without pulling jobs-worker's large
 * transitive import graph into test modules. This test stubs the
 * schedule-state module so calls from config-watcher can be counted
 * directly.
 *
 * Two layers are exercised:
 *   1. Pure helper test for cleanupSettingsChanged().
 *   2. Integration test asserting ConfigWatcher.refreshConfigFromSources
 *      invokes resetCleanupScheduleThrottle at the right times.
 *
 * memory-jobs-worker-backoff.test.ts covers the jobs-worker throttle
 * semantics directly.
 */


// ---------------------------------------------------------------------------
// 1. Pure helper test — cleanupSettingsChanged
// ---------------------------------------------------------------------------

describe("cleanupSettingsChanged", () => {
  const base: MemoryCleanupConfig = {
    enabled: true,
    supersededItemRetentionMs: 30 * 24 * 60 * 60 * 1000,
    conversationRetentionDays: 0,
    llmRequestLogRetentionMs: 1 * 24 * 60 * 60 * 1000,
  };

  test("returns false when either side is undefined", () => {
    expect(cleanupSettingsChanged(undefined, base)).toBe(false);
    expect(cleanupSettingsChanged(base, undefined)).toBe(false);
    expect(cleanupSettingsChanged(undefined, undefined)).toBe(false);
  });

  test("returns false when all fields are equal", () => {
    expect(cleanupSettingsChanged(base, { ...base })).toBe(false);
  });

  test("returns true when llmRequestLogRetentionMs changes", () => {
    expect(
      cleanupSettingsChanged(base, {
        ...base,
        llmRequestLogRetentionMs: 7 * 24 * 60 * 60 * 1000,
      }),
    ).toBe(true);
  });

  test("returns true when conversationRetentionDays changes", () => {
    expect(
      cleanupSettingsChanged(base, {
        ...base,
        conversationRetentionDays: 30,
      }),
    ).toBe(true);
  });

  test("returns true when cleanup.enabled toggles", () => {
    expect(cleanupSettingsChanged(base, { ...base, enabled: false })).toBe(
      true,
    );
  });

  test("returns false when only non-tracked fields change", () => {
    // supersededItemRetentionMs is intentionally excluded — it is a daemon
    // tunable, not a user-facing UI setting.
    expect(
      cleanupSettingsChanged(base, {
        ...base,
        supersededItemRetentionMs: 0,
      }),
    ).toBe(false);
  });

  test("returns true when llmRequestLogRetentionMs changes from number to null", () => {
    expect(
      cleanupSettingsChanged(base, {
        ...base,
        llmRequestLogRetentionMs: null,
      }),
    ).toBe(true);
  });

  test("returns true when llmRequestLogRetentionMs changes from null to number", () => {
    const nullBase = { ...base, llmRequestLogRetentionMs: null };
    expect(
      cleanupSettingsChanged(nullBase, {
        ...nullBase,
        llmRequestLogRetentionMs: 86_400_000,
      }),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. Integration test — ConfigWatcher calls resetCleanupScheduleThrottle
// ---------------------------------------------------------------------------

// Track calls from config-watcher into the (mocked) cleanup-schedule-state.
let resetCleanupScheduleThrottleCalls = 0;


// Seed `memory.cleanup` in the real workspace config.json. Each call replaces
// the whole `memory` key, so tests simulate a user writing a new config.json
// by re-seeding with different cleanup values; the real loader cache picks the
// change up on the next getConfig() after invalidation (or via the file
// signature check).
function seedCleanup(
  overrides: Partial<{
    enabled: boolean;
    supersededItemRetentionMs: number;
    conversationRetentionDays: number;
    llmRequestLogRetentionMs: number | null;
  }> = {},
): void {
  setConfig("memory", {
    cleanup: {
      enabled: true,
      supersededItemRetentionMs: 30 * 24 * 60 * 60 * 1000,
      conversationRetentionDays: 0,
      llmRequestLogRetentionMs: 1 * 24 * 60 * 60 * 1000,
      ...overrides,
    },
  });
}







// Import ConfigWatcher AFTER mocks are declared.
const { ConfigWatcher: ThrottleResetConfigWatcher } = await import("./config-watcher.js");

describe("ThrottleResetConfigWatcher.refreshConfigFromSources cleanup throttle reset", () => {
  beforeEach(() => {
    resetCleanupScheduleThrottleCalls = 0;
    seedCleanup();
  });

  test("resets throttle when llmRequestLogRetentionMs changes", async () => {
    const watcher = new ThrottleResetConfigWatcher();
    // Seed the initial fingerprint (this also primes the loader cache) so
    // refreshConfigFromSources can compare the prev and next snapshots.
    watcher.initFingerprint(getConfig());

    // Simulate the user changing retention from 1d to 7d via the UI — this
    // writes config.json for real.
    seedCleanup({
      llmRequestLogRetentionMs: 7 * 24 * 60 * 60 * 1000,
    });

    const changed = await watcher.refreshConfigFromSources();
    expect(changed).toBe(true);
    expect(resetCleanupScheduleThrottleCalls).toBe(1);
  });

  test("resets throttle when the loader cache has already observed the disk change", async () => {
    const watcher = new ThrottleResetConfigWatcher();
    watcher.initFingerprint(getConfig());

    seedCleanup({
      llmRequestLogRetentionMs: 7 * 24 * 60 * 60 * 1000,
    });
    // The loader's file-signature check re-reads the changed file on this
    // access, so the cache already holds the new config before the refresh.
    getConfig();

    const changed = await watcher.refreshConfigFromSources();
    expect(changed).toBe(true);
    expect(resetCleanupScheduleThrottleCalls).toBe(1);
  });

  test("does NOT reset throttle when config is identical (no fingerprint change)", async () => {
    const watcher = new ThrottleResetConfigWatcher();
    watcher.initFingerprint(getConfig());

    // No change: config.json keeps the same value.
    const changed = await watcher.refreshConfigFromSources();
    expect(changed).toBe(false);
    expect(resetCleanupScheduleThrottleCalls).toBe(0);
  });

  test("does NOT reset throttle when an unrelated cleanup field changes", async () => {
    const watcher = new ThrottleResetConfigWatcher();
    watcher.initFingerprint(getConfig());

    // supersededItemRetentionMs is a daemon tunable, not a user-facing
    // setting. The fingerprint changes but the tracked cleanup retention
    // fields don't, so the throttle should NOT be reset.
    seedCleanup({ supersededItemRetentionMs: 60_000 });

    const changed = await watcher.refreshConfigFromSources();
    expect(changed).toBe(true);
    expect(resetCleanupScheduleThrottleCalls).toBe(0);
  });

  test("resets throttle when conversationRetentionDays changes", async () => {
    const watcher = new ThrottleResetConfigWatcher();
    watcher.initFingerprint(getConfig());

    seedCleanup({ conversationRetentionDays: 30 });

    const changed = await watcher.refreshConfigFromSources();
    expect(changed).toBe(true);
    expect(resetCleanupScheduleThrottleCalls).toBe(1);
  });

  test("resets throttle when llmRequestLogRetentionMs changes from number to null", async () => {
    const watcher = new ThrottleResetConfigWatcher();
    watcher.initFingerprint(getConfig());

    seedCleanup({ llmRequestLogRetentionMs: null });

    const changed = await watcher.refreshConfigFromSources();
    expect(changed).toBe(true);
    expect(resetCleanupScheduleThrottleCalls).toBe(1);
  });

  test("end-to-end: retention change via watcher triggers repeated resets", async () => {
    // This is the user-facing regression guarantee: each time the user
    // changes retention via the UI, refreshConfigFromSources calls the
    // cleanup-schedule-state throttle reset so the next scheduler tick
    // re-evaluates without waiting out the retention-derived window.
    //
    // Because cleanup-schedule-state is mocked here, we verify the
    // CONTRACT (resetCleanupScheduleThrottle is called) rather than the
    // internal state. memory-jobs-worker-backoff tests cover the
    // jobs-worker throttle semantics independently.
    const watcher = new ThrottleResetConfigWatcher();
    watcher.initFingerprint(getConfig());

    expect(resetCleanupScheduleThrottleCalls).toBe(0);

    seedCleanup({
      llmRequestLogRetentionMs: 3 * 24 * 60 * 60 * 1000,
    });
    await watcher.refreshConfigFromSources();
    expect(resetCleanupScheduleThrottleCalls).toBe(1);

    // Changing retention again should trigger another reset, confirming
    // the wiring holds up for repeated edits.
    seedCleanup({
      llmRequestLogRetentionMs: 14 * 24 * 60 * 60 * 1000,
    });
    await watcher.refreshConfigFromSources();
    expect(resetCleanupScheduleThrottleCalls).toBe(2);
  });
});

mock.module("../persistence/cleanup-schedule-state.js", () => ({
  resetCleanupScheduleThrottle: () => {
    resetCleanupScheduleThrottleCalls++;
  },
  getLastScheduledCleanupEnqueueMs: () => 0,
  markScheduledCleanupEnqueued: () => {},
}));
mock.module("../signals/cancel.js", () => ({
  handleCancelSignal: () => {},
}));
mock.module("../signals/conversation-undo.js", () => ({
  handleConversationUndoSignal: () => {},
}));
mock.module("../signals/emit-event.js", () => ({
  handleEmitEventSignal: () => {},
}));
