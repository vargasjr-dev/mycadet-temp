import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { beforeEach, describe } from "bun:test";

import { z } from "zod";

import { assertNotLiveDb } from "../__tests__/assert-not-live-db.js";
import { resetDbForTesting } from "../__tests__/db-test-helpers.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { waitFor } from "../__tests__/helpers/wait-for.js";
import { mockHttp } from "../__tests__/requests-mock.js";
import { setCloudAssistantId } from "../config/env.js";
import { credentialKey } from "../security/credential-key.js";
import { getLogsDbPath } from "../util/logs-db-path.js";
import {
  getLogsSqlite,
  getSqlite,
  SQLITE_BUSY_TIMEOUT_MS,
} from "./db-connection.js";
import { getDb } from "./db-connection.js";
import { getLogsDb } from "./db-connection.js";
import { initializeDb } from "./db-init.js";
import { resetClickHouseLlmRequestLogSinkForTests } from "./llm-request-log-sink-clickhouse.js";
import {
  getRequestLogById,
  getRequestLogsByConversationId,
  recordRequestLog,
  recordSyntheticAgentErrorMessageLog,
} from "./llm-request-log-store.js";
import {
  backfillMessageIdOnLogs,
  relinkLlmRequestLogs,
  setAgentLoopExitReasonOnLatestLog,
} from "./llm-request-log-store.js";
import { llmRequestLogs } from "./schema/infrastructure.js";

const originalWorkspaceDir = process.env.CADET_WORKSPACE_DIR;
const originalAllowRealWorkspace =
  process.env.CADET_ALLOW_REAL_WORKSPACE_IN_TESTS;
const originalTestRealWorkspace = process.env.CADET_TEST_REAL_WORKSPACE_DIR;
const originalHome = process.env.HOME;

afterEach(() => {
  resetDbForTesting();
  if (originalWorkspaceDir === undefined) {
    delete process.env.CADET_WORKSPACE_DIR;
  } else {
    process.env.CADET_WORKSPACE_DIR = originalWorkspaceDir;
  }

  if (originalAllowRealWorkspace === undefined) {
    delete process.env.CADET_ALLOW_REAL_WORKSPACE_IN_TESTS;
  } else {
    process.env.CADET_ALLOW_REAL_WORKSPACE_IN_TESTS =
      originalAllowRealWorkspace;
  }

  if (originalTestRealWorkspace === undefined) {
    delete process.env.CADET_TEST_REAL_WORKSPACE_DIR;
  } else {
    process.env.CADET_TEST_REAL_WORKSPACE_DIR = originalTestRealWorkspace;
  }

  if (originalHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = originalHome;
  }
});

describe("per-test workspace isolation", () => {
  const workspace = process.env.CADET_WORKSPACE_DIR!;
  const fixture = join(workspace, "preload-fixture.txt");
  const marker = join(workspace, "preload-marker.txt");
  const cloudUrl = process.env.CADET_CLOUD_URL;

  beforeAll(() => {
    writeFileSync(fixture, "suite");
  });

  afterAll(() => {
    rmSync(fixture, { force: true });
  });

  test.each(["first", "second"])(
    "isolates the %s test while preserving suite setup",
    (value) => {
      expect(readFileSync(fixture, "utf8")).toBe("suite");
      expect(existsSync(marker)).toBe(false);
      expect(process.env.CADET_CLOUD_URL).toBe(cloudUrl);
      const db = getSqlite();
      expect(
        db
          .query("SELECT name FROM sqlite_master WHERE name = 'preload_marker'")
          .get(),
      ).toBeNull();

      db.exec("CREATE TABLE preload_marker (id INTEGER PRIMARY KEY)");
      writeFileSync(fixture, value);
      writeFileSync(marker, value);
      process.env.CADET_CLOUD_URL = "https://changed.invalid";
    },
  );
});

test("getDb refuses test runs without an isolated workspace", () => {
  resetDbForTesting();
  delete process.env.CADET_WORKSPACE_DIR;
  delete process.env.CADET_ALLOW_REAL_WORKSPACE_IN_TESTS;

  expect(() => getDb()).toThrow(
    "Refusing to open the assistant DB during tests without CADET_WORKSPACE_DIR",
  );
});

test("getDb refuses the real workspace during tests even when explicitly set", () => {
  resetDbForTesting();
  process.env.CADET_TEST_REAL_WORKSPACE_DIR = join(
    homedir(),
    ".local",
    "share",
    "cadet",
    "workspace",
  );
  process.env.CADET_WORKSPACE_DIR = join(
    homedir(),
    ".local",
    "share",
    "cadet",
    "workspace",
  );
  delete process.env.CADET_ALLOW_REAL_WORKSPACE_IN_TESTS;

  expect(() => getDb()).toThrow(
    "Refusing to open the real assistant workspace DB during tests",
  );
});

test("getDb refuses symlink aliases to the real workspace during tests", () => {
  resetDbForTesting();
  const testRoot = realpathSync(
    mkdtempSync(join(tmpdir(), "cadet-db-isolation-")),
  );

  try {
    const fakeHome = join(testRoot, "home");
    const realWorkspace = join(fakeHome, ".cadet", "workspace");
    const aliasParent = join(testRoot, "aliases");
    const workspaceAlias = join(aliasParent, "workspace-link");

    mkdirSync(realWorkspace, { recursive: true });
    mkdirSync(aliasParent, { recursive: true });
    symlinkSync(realWorkspace, workspaceAlias, "dir");

    process.env.HOME = fakeHome;
    process.env.CADET_WORKSPACE_DIR = workspaceAlias;
    process.env.CADET_TEST_REAL_WORKSPACE_DIR = realWorkspace;
    delete process.env.CADET_ALLOW_REAL_WORKSPACE_IN_TESTS;

    expect(() => getDb()).toThrow(
      "Refusing to open the real assistant workspace DB during tests",
    );
  } finally {
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("getDb refuses missing children under symlink aliases to the real workspace", () => {
  resetDbForTesting();
  const testRoot = realpathSync(
    mkdtempSync(join(tmpdir(), "cadet-db-isolation-")),
  );

  try {
    const fakeHome = join(testRoot, "home");
    const realWorkspace = join(fakeHome, ".cadet", "workspace");
    const aliasParent = join(testRoot, "aliases");
    const workspaceLink = join(aliasParent, "workspace-link");
    const missingChild = join(workspaceLink, "new-test-workspace");

    mkdirSync(realWorkspace, { recursive: true });
    mkdirSync(aliasParent, { recursive: true });
    symlinkSync(realWorkspace, workspaceLink, "dir");

    process.env.HOME = fakeHome;
    process.env.CADET_WORKSPACE_DIR = missingChild;
    process.env.CADET_TEST_REAL_WORKSPACE_DIR = realWorkspace;
    delete process.env.CADET_ALLOW_REAL_WORKSPACE_IN_TESTS;

    expect(() => getDb()).toThrow(
      "Refusing to open the real assistant workspace DB during tests",
    );
  } finally {
    rmSync(testRoot, { recursive: true, force: true });
  }
});

/**
 * Tests the master switch for LLM request logging (`llmRequestLogs.enabled`).
 * When logging is off, the store's insert paths (`recordRequestLog`,
 * `recordSyntheticAgentErrorMessageLog`) must skip the write entirely — no
 * prompt/completion payload lands on disk — and return `null`. The read-side
 * 4xx is exercised separately at the route layer.
 */

function setLlmRequestLogging(enabled: boolean): void {
  setConfig("llmRequestLogs", { readSource: "local", enabled });
}

await initializeDb();

function resetLogs(): void {
  getLogsDb()!.delete(llmRequestLogs).run();
}

describe("llmRequestLogs.enabled write gate", () => {
  beforeEach(() => {
    resetLogs();
    setLlmRequestLogging(true);
  });

  test("recordRequestLog writes normally when logging is enabled", () => {
    const id = recordRequestLog("conv-1", '{"req":1}', '{"res":1}');
    expect(id).not.toBeNull();
    expect(getRequestLogById(id!)).not.toBeNull();
  });

  test("recordRequestLog skips the write when logging is disabled", () => {
    setLlmRequestLogging(false);
    const id = recordRequestLog("conv-1", '{"req":1}', '{"res":1}');
    expect(id).toBeNull();
    expect(getRequestLogsByConversationId("conv-1")).toEqual([]);
  });

  test("recordSyntheticAgentErrorMessageLog skips the write when disabled", () => {
    setLlmRequestLogging(false);
    const id = recordSyntheticAgentErrorMessageLog({
      conversationId: "conv-2",
      messageId: "msg-2",
      exitReason: "budget_yield_unrecovered",
      noticeText: "Out of budget.",
      preparedRequest: null,
      createdAt: Date.now(),
    });
    expect(id).toBeNull();
    expect(getRequestLogsByConversationId("conv-2")).toEqual([]);
  });

  test("re-enabling logging restores writes", () => {
    setLlmRequestLogging(false);
    expect(recordRequestLog("conv-3", '{"req":1}', '{"res":1}')).toBeNull();
    setLlmRequestLogging(true);
    const id = recordRequestLog("conv-3", '{"req":2}', '{"res":2}');
    expect(id).not.toBeNull();
    expect(getRequestLogsByConversationId("conv-3")).toHaveLength(1);
  });
});

/**
 * When ClickHouse owns LLM-request-log writes, the store's post-hoc mutators
 * dispatch to the ClickHouse writer, whose mutation methods are no-ops
 * (INSERT-only backend) — so stale local SQLite rows from earlier local-mode
 * turns are never touched (e.g. `setAgentLoopExitReasonOnLatestLog` must not
 * stamp this turn's reason onto an unrelated prior call). These tests seed a
 * local row in local mode, flip `readSource` to `clickhouse`, and assert each
 * mutator leaves the local row untouched.
 */

// The seeded read source drives the writer resolution: local SQLite writer
// vs the ClickHouse sink (whose mutators are no-ops).
const CLICKHOUSE_CONFIG = {
  database: "default",
  table: "llm_request_logs",
  user: "default",
};

function setReadSource(readSource: "local" | "clickhouse"): void {
  setConfig("llmRequestLogs", { readSource, clickhouse: CLICKHOUSE_CONFIG });
}

await initializeDb();

/** Seed one local SQLite row in local-write mode and return its id. */
function seedLocalRow(
  conversationId: string,
  opts: { messageId?: string } = {},
): string {
  setReadSource("local");
  const id = recordRequestLog(
    conversationId,
    '{"req":1}',
    '{"res":1}',
    opts.messageId,
    "anthropic",
    "mainAgent",
  );
  expect(id).not.toBeNull();
  return id!;
}

describe("SQLite mutators skip when ClickHouse owns writes", () => {
  beforeEach(() => {
    resetLogs();
    setReadSource("local");
  });

  test("setAgentLoopExitReasonOnLatestLog stamps in local mode", () => {
    const id = seedLocalRow("conv-1");
    setAgentLoopExitReasonOnLatestLog("conv-1", "no_tool_calls");
    expect(getRequestLogById(id)?.agentLoopExitReason).toBe("no_tool_calls");
  });

  test("setAgentLoopExitReasonOnLatestLog leaves stale local rows untouched in ClickHouse mode", () => {
    // An older local-mode row with a NULL exit reason (a normal intermediate
    // call). A later ClickHouse-mode turn must NOT stamp it.
    const staleId = seedLocalRow("conv-1");
    setReadSource("clickhouse");
    setAgentLoopExitReasonOnLatestLog("conv-1", "yield_to_user");
    expect(getRequestLogById(staleId)?.agentLoopExitReason).toBeNull();
  });

  test("backfillMessageIdOnLogs leaves stale local rows untouched in ClickHouse mode", () => {
    const staleId = seedLocalRow("conv-2"); // messageId NULL
    expect(getRequestLogById(staleId)?.messageId).toBeNull();
    setReadSource("clickhouse");
    backfillMessageIdOnLogs("conv-2", "msg-new");
    expect(getRequestLogById(staleId)?.messageId).toBeNull();
  });

  test("relinkLlmRequestLogs leaves stale local rows untouched in ClickHouse mode", () => {
    const staleId = seedLocalRow("conv-3", { messageId: "m1" });
    expect(getRequestLogById(staleId)?.messageId).toBe("m1");
    setReadSource("clickhouse");
    relinkLlmRequestLogs(["m1"], "m2");
    expect(getRequestLogById(staleId)?.messageId).toBe("m1");
  });

  test("backfillMessageIdOnLogs still works in local mode", () => {
    const id = seedLocalRow("conv-4");
    backfillMessageIdOnLogs("conv-4", "msg-local");
    expect(getRequestLogById(id)?.messageId).toBe("msg-local");
  });
});

/**
 * Tests that the store's write path routes to ClickHouse instead of local
 * SQLite when a ClickHouse sink is configured — and stays on SQLite
 * otherwise. Inspect the outgoing JSONEachRow inserts.
 */
const capturedRows: unknown[] = [];
describe("write routing between SQLite and ClickHouse", () => {
  beforeEach(() => {
    resetClickHouseLlmRequestLogSinkForTests();
    setReadSource("local");
    resetLogs();
    capturedRows.length = 0;
    setCloudAssistantId("test");
    useMemorySecureKeys({
      [credentialKey("clickhouse", "url")]: "https://logs.test",
      [credentialKey("clickhouse", "password")]: "password",
    });
    mockHttp().on("logs.test", ({ url, body }) => {
      if (new URL(url).searchParams.get("query")?.startsWith("INSERT")) {
        capturedRows.push(body);
      }
      return new Response("");
    });
  });
  afterEach(() => {
    setCloudAssistantId(undefined);
    setReadSource("local");
    resetClickHouseLlmRequestLogSinkForTests();
  });
  test("writes to local SQLite when no ClickHouse sink is configured", () => {
    const id = recordRequestLog(
      "conv-local",
      '{"req":1}',
      '{"res":1}',
      undefined,
      "anthropic",
      "mainAgent",
    );
    expect(id).not.toBeNull();
    expect(capturedRows).toHaveLength(0);
    const rows = getRequestLogsByConversationId("conv-local");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.provider).toBe("anthropic");
  });

  test("routes to ClickHouse and skips SQLite when a sink is configured", async () => {
    setReadSource("clickhouse");
    const id = recordRequestLog(
      "conv-ch",
      '{"req":1}',
      '{"res":1}',
      "msg-ch",
      "openai",
      "mainAgent",
    );
    expect(id).not.toBeNull();
    // Nothing landed in the local table.
    expect(getRequestLogsByConversationId("conv-ch")).toEqual([]);
    // The row went to the sink, carrying the same id and call site.
    await waitFor(() => capturedRows.length > 0);
    expect(capturedRows).toHaveLength(1);
    expect(capturedRows[0]).toMatchObject({
      id,
      conversation_id: "conv-ch",
      call_site: "mainAgent",
    });
  });

  test("routes synthetic error rows to ClickHouse too", async () => {
    setReadSource("clickhouse");
    const id = recordSyntheticAgentErrorMessageLog({
      conversationId: "conv-ch-2",
      messageId: "msg-ch-2",
      exitReason: "budget_yield_unrecovered",
      noticeText: "Out of budget.",
      preparedRequest: null,
      createdAt: 1_700_000_000_000,
    });
    expect(id).not.toBeNull();
    expect(getRequestLogsByConversationId("conv-ch-2")).toEqual([]);
    await waitFor(() => capturedRows.length > 0);
    expect(capturedRows).toHaveLength(1);
    expect(capturedRows[0]).toMatchObject({
      call_site: "syntheticAgentErrorMessage",
    });
  });
});

/**
 * Tests the main DB's read-only connection mode — the resource monitor
 * process's posture — via a spawned subprocess (`main-db-readonly-probe.ts`)
 * with its own temp workspace. Read-only mode and the connection singletons
 * are process-global, so exercising them in the shared test-runner process
 * would poison every later test file in the same invocation.
 */
describe("main DB read-only mode (resource monitor posture)", () => {
  test("probe subprocess: reads work, main writes fail, telemetry stays writable", () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), "readonly-probe-"));
    try {
      const probePath = join(
        import.meta.dir,
        "__tests__",
        "main-db-readonly-probe.ts",
      );
      const result = Bun.spawnSync({
        cmd: ["bun", probePath],
        env: { ...process.env, CADET_WORKSPACE_DIR: workspaceDir },
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = result.stdout.toString();
      const stderr = result.stderr.toString();
      expect(`${stdout}\n${stderr}`).toContain("READONLY_PROBE_OK");
      expect(result.exitCode).toBe(0);
    } finally {
      assertNotLiveDb(join(workspaceDir, "data", "db", "assistant.db"));
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  }, 60_000);
});

/**
 * Locks in that every assistant SQLite connection shares one busy_timeout.
 *
 * `runAsyncSqlite` can open an out-of-process (sqlite3 CLI) or transient
 * in-process connection that writes the same database file as the live
 * daemon connection. If those connections don't wait the same amount of
 * time for a lock, a concurrent writer fails immediately with SQLITE_BUSY
 * instead of waiting its turn. The shared `SQLITE_BUSY_TIMEOUT_MS` constant
 * is the single source of truth; this test guards against the live daemon
 * connection drifting away from it.
 */
test("the daemon connection runs with the shared busy_timeout", () => {
  const sqlite = getSqlite();
  const value = z
    .looseObject({ timeout: z.number() })
    .parse(sqlite.query("PRAGMA busy_timeout").get()).timeout;
  expect(value).toBe(SQLITE_BUSY_TIMEOUT_MS);
});

describe("logs database connection", () => {
  test("opens the logs file and creates it on disk in WAL mode", () => {
    const logs = getLogsSqlite();
    expect(logs).not.toBeNull();
    expect(existsSync(getLogsDbPath())).toBe(true);

    const mode = logs!
      .query<{ journal_mode: string }, []>("PRAGMA journal_mode")
      .get();
    expect(mode?.journal_mode).toBe("wal");
  });

  test("the main connection does not attach the logs file", () => {
    const attached = getSqlite()
      .query<{ name: string }, []>("PRAGMA database_list")
      .all();
    expect(attached.some((e) => e.name === "logs")).toBe(false);
  });

  test("llm_request_logs lives in the logs connection, not main", () => {
    const inLogs = getLogsSqlite()!
      .query<
        { name: string },
        []
      >(`SELECT name FROM sqlite_master WHERE type='table' AND name='llm_request_logs'`)
      .get();
    expect(inLogs?.name).toBe("llm_request_logs");

    const inMain = getSqlite()
      .query<
        { name: string },
        []
      >(`SELECT name FROM main.sqlite_master WHERE name='llm_request_logs'`)
      .get();
    expect(inMain).toBeNull();
  });
});
