/**
 * Install a safe workspace before test modules load. Bun runs this preload
 * once per process, then runs our beforeEach after each suite's beforeAll.
 * Each test gets a copy of that setup at the same path so module-level paths
 * and fixtures remain valid. Local afterEach hooks run before our cleanup.
 *
 * No source-module imports
 * ------------------------
 * The only static imports in this file are node stdlib (`node:fs`,
 * `node:os`, `node:path`), `bun:test`, and helpers in this same directory.
 * Importing from the assistant directly runs the risk of triggering import
 * time side effects and import from node modules that may not exist in
 * some environments.
 */

import {
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach } from "bun:test";

import { resetDbForTesting } from "./db-test-helpers.js";
import { saveEnv } from "./helpers/test-env.js";
import {
  resetRequestMockChannels,
  startGatewayFixture,
} from "./requests-mock.js";

// --- Phase 1: env override (zero source-module imports above this point) ---

const savePreloadEnv = () =>
  saveEnv(
    "CADET_WORKSPACE_DIR",
    "CADET_CLOUD_URL",
    "VIPS_CONCURRENCY",
    "IS_CONTAINERIZED",
    "CES_CREDENTIAL_URL",
    "CES_SOCKET_DIR",
    "GATEWAY_IPC_SOCKET_DIR",
  );
const restoreEnv = savePreloadEnv();
const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "cadet-test-")));
const testDir = join(tmpRoot, "workspace");
mkdirSync(testDir);
process.env.CADET_WORKSPACE_DIR = testDir;
process.env.CADET_CLOUD_URL = "https://test.mycadet.ai";
// Cap libvips threads so image conversions don't stampede the shared
// CI cores when many worker processes run sharp at once.
process.env.VIPS_CONCURRENCY = "1";
process.exitCode = 0;

// Seed this workspace from the prebuilt "migrated" fixture (a pre-migrated set
// of the four assistant DBs) so a test's initializeDb() finds an already-migrated
// DB and the migration runner no-ops instead of re-running the whole chain; when
// CADET_TEST_FIXTURES_DIR is unset (a lone `bun test`) nothing is copied and the
// full chain runs. Plain recursive file copy — no `src/` import.
const fixturesDir = process.env.CADET_TEST_FIXTURES_DIR;
if (fixturesDir) {
  cpSync(join(fixturesDir, "migrated"), testDir, { recursive: true });
}

// Prevent tests from routing credential ops through the real CES. The HTTP
// failover arm dies with IS_CONTAINERIZED/CES_CREDENTIAL_URL; the RPC primary
// dies with a dead per-process socket dir — deleting the var is not enough,
// discovery falls back to the hardcoded /run/ces-ipc, which fronts the
// real vault on containerized dev machines.
delete process.env.IS_CONTAINERIZED;
delete process.env.CES_CREDENTIAL_URL;
const absentCesDir = join(tmpRoot, "ces-ipc-absent");
process.env.CES_SOCKET_DIR = absentCesDir;

// A test runs daemon code in-process, so it acts as the main daemon for the
// event hub's publish routing (a non-daemon forwards publishes over IPC to a
// daemon that isn't there). Default the shared process-role slot to true; a
// test simulating a worker overrides it. Written directly (not via
// `runtime/process-role.ts`) to keep the preload free of source-module imports;
// the slot is typed by the ambient `CadetAssistantNamespace` global (declared
// in `src/mycadet-namespace.d.ts`), so no import is needed to touch it.
(globalThis.cadetAssistant ??= {}).mainProcess = true;

// --- Phase 2: install the IPC mock (no source-module imports) ---

// Mock gateway IPC so no test accidentally connects to a real gateway socket.
// The transport answers a sentinel for `get_feature_flags` to short-circuit
// the retry loop in `initFeatureFlagOverrides()`. Tests that need specific
// IPC behavior use `useGatewayRequests()` (`.on`, `.setDefaults`,
// `.failFirstN`).
// Persistent clients keep a live socket between calls. Keep the listener
// alive and reset its request handlers and history in afterEach.
const closeGateway = await startGatewayFixture(tmpRoot);

// Only move directories the preload created. A suite can point the workspace
// environment variable elsewhere without giving us ownership of that path.
const baseline = join(tmpRoot, "baseline");
const discarded = join(tmpRoot, "discarded");
let restoreTestState: (() => void) | undefined;

function finishTest() {
  if (!restoreTestState) {
    return;
  }
  resetDbForTesting();
  restoreTestState();
  // Move the whole tree aside before deleting it. Removing a live workspace
  // recursively can race a background writer recreating a child directory.
  if (existsSync(testDir)) {
    renameSync(testDir, discarded);
  }
  renameSync(baseline, testDir);
  restoreTestState = undefined;
  rmSync(discarded, { recursive: true, force: true });
  rmSync(absentCesDir, { recursive: true, force: true });
}

beforeEach(() => {
  // A failing local hook can prevent Bun from reaching the global afterEach.
  finishTest();
  const restore = savePreloadEnv();
  const previousRole = globalThis.cadetAssistant?.mainProcess;
  const previousExitCode = process.exitCode;
  // Close SQLite before copying so committed WAL changes are checkpointed.
  resetDbForTesting();
  cpSync(testDir, baseline, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  });
  restoreTestState = () => {
    restore();
    (globalThis.cadetAssistant ??= {}).mainProcess = previousRole;
    process.exitCode = previousExitCode;
  };
});

afterEach(() => {
  try {
    resetRequestMockChannels();
  } finally {
    finishTest();
  }
});

afterAll(() => {
  resetDbForTesting();
  closeGateway();
  process.exitCode = 0;
  restoreEnv();
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});
