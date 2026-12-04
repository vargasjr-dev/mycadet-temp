/**
 * Tests for the gateway log tail handler.
 *
 * Verifies:
 * - Returns empty result when the log dir doesn't exist
 * - Returns empty result when no files match the log pattern
 * - Returns last N entries in chronological order
 * - Filters by minimum log level
 * - Filters by module
 * - Skips malformed JSON lines
 * - Sets truncated: true when more entries exist than n
 * - Sets truncated: false when fewer entries exist than n
 * - Spans multiple log files for multi-day queries
 * - Clamps n=1001 to 1000
 * - Returns 400 for invalid level param
 * - Handles filesystem errors gracefully
 */

import { describe, test, expect, afterEach, mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Mocks — must be registered before importing the handler
// ---------------------------------------------------------------------------

mock.module("../../logger.js", () => {
  const noop = () => {};
  const noopLogger = {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    trace: noop,
    fatal: noop,
    child: () => noopLogger,
  };
  return {
    getLogger: () => noopLogger,
    initLogger: noop,
    LOG_FILE_PATTERN: /^gateway-(\d{4}-\d{2}-\d{2})\.log$/,
    LOG_FILE_JSON_PATTERN: /^gateway-(\d{4}-\d{2}-\d{2})\.jsonl$/,
  };
});

// Import handler after mocks
const { handleLogTail } = await import("./log-tail.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let tmpDir: string;
let securityDir: string | undefined;
const savedSecurityDir = process.env.GATEWAY_SECURITY_DIR;

/**
 * Stages a fresh log dir under a per-test security dir and wires the env so
 * `getGatewayLogDir()` resolves to it — the handler reads the dir from the
 * shared path helpers, not from config.
 */
function makeLogDir(): string {
  securityDir = mkdtempSync(join(tmpdir(), "gw-log-tail-test-"));
  tmpDir = join(securityDir, "logs");
  mkdirSync(tmpDir, { recursive: true });
  process.env.GATEWAY_SECURITY_DIR = securityDir;
  return tmpDir;
}

function makeReq(url: string): Request {
  return new Request(url);
}

function makeLogLine(
  level: number,
  msg: string,
  extras?: Record<string, unknown>,
): string {
  return JSON.stringify({ level, msg, time: Date.now(), ...extras });
}

afterEach(() => {
  if (securityDir) {
    rmSync(securityDir, { recursive: true, force: true });
    securityDir = undefined;
  }
  process.env.GATEWAY_SECURITY_DIR = savedSecurityDir;
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("log-tail handler", () => {
  test("log dir doesn't exist → returns { lines: [], truncated: false }", async () => {
    securityDir = mkdtempSync(join(tmpdir(), "gw-log-tail-test-"));
    process.env.GATEWAY_SECURITY_DIR = securityDir;
    // No logs/ subdir created — the handler must treat that as empty.
    const res = await handleLogTail(
      makeReq("http://localhost:7830/v1/logs/tail"),
    );
    const body = await res.json();
    expect(body).toEqual({ lines: [], truncated: false });
  });

  test("dir exists but no files matching pattern → returns { lines: [], truncated: false }", async () => {
    tmpDir = makeLogDir();
    writeFileSync(join(tmpDir, "other.log"), "some content\n");

    const res = await handleLogTail(
      makeReq("http://localhost:7830/v1/logs/tail"),
    );
    const body = await res.json();
    expect(body).toEqual({ lines: [], truncated: false });
  });

  test("single file with 5 entries, n=3 → returns last 3 in chronological order, truncated: true", async () => {
    tmpDir = makeLogDir();

    const lines = [
      makeLogLine(30, "entry 1"),
      makeLogLine(30, "entry 2"),
      makeLogLine(30, "entry 3"),
      makeLogLine(30, "entry 4"),
      makeLogLine(30, "entry 5"),
    ];
    writeFileSync(join(tmpDir, "gateway-2026-05-04.jsonl"), lines.join("\n"));

    const res = await handleLogTail(
      makeReq("http://localhost:7830/v1/logs/tail?n=3"),
    );
    const body = (await res.json()) as {
      lines: { msg: string }[];
      truncated: boolean;
    };

    expect(body.truncated).toBe(true);
    expect(body.lines).toHaveLength(3);
    // Chronological order: entries 3, 4, 5
    expect(body.lines[0].msg).toBe("entry 3");
    expect(body.lines[1].msg).toBe("entry 4");
    expect(body.lines[2].msg).toBe("entry 5");
  });

  test("level=error query param filters to levels >= 50", async () => {
    tmpDir = makeLogDir();

    const lines = [
      makeLogLine(20, "debug msg"),
      makeLogLine(30, "info msg"),
      makeLogLine(50, "error msg"),
      makeLogLine(60, "fatal msg"),
    ];
    writeFileSync(join(tmpDir, "gateway-2026-05-04.jsonl"), lines.join("\n"));

    const res = await handleLogTail(
      makeReq("http://localhost:7830/v1/logs/tail?level=error"),
    );
    const body = (await res.json()) as {
      lines: { msg: string }[];
      truncated: boolean;
    };

    expect(body.lines).toHaveLength(2);
    const msgs = body.lines.map((l) => l.msg);
    expect(msgs).toContain("error msg");
    expect(msgs).toContain("fatal msg");
    expect(msgs).not.toContain("debug msg");
    expect(msgs).not.toContain("info msg");
  });

  test("module=mcp query param: only mcp entries returned", async () => {
    tmpDir = makeLogDir();

    const lines = [
      makeLogLine(30, "mcp message", { module: "mcp" }),
      makeLogLine(30, "trust message", { module: "trust" }),
      makeLogLine(30, "another mcp", { module: "mcp" }),
    ];
    writeFileSync(join(tmpDir, "gateway-2026-05-04.jsonl"), lines.join("\n"));

    const res = await handleLogTail(
      makeReq("http://localhost:7830/v1/logs/tail?module=mcp"),
    );
    const body = (await res.json()) as {
      lines: { msg: string; module: string }[];
      truncated: boolean;
    };

    expect(body.lines).toHaveLength(2);
    for (const line of body.lines) {
      expect(line.module).toBe("mcp");
    }
  });

  test("malformed JSON lines are silently skipped", async () => {
    tmpDir = makeLogDir();

    const lines = ["not json", makeLogLine(30, "valid entry"), "{broken json"];
    writeFileSync(join(tmpDir, "gateway-2026-05-04.jsonl"), lines.join("\n"));

    const res = await handleLogTail(
      makeReq("http://localhost:7830/v1/logs/tail"),
    );
    const body = (await res.json()) as {
      lines: { msg: string }[];
      truncated: boolean;
    };

    expect(body.lines).toHaveLength(1);
    expect(body.lines[0].msg).toBe("valid entry");
  });

  test("n=2 with 4 matching entries → truncated: true", async () => {
    tmpDir = makeLogDir();

    const lines = [
      makeLogLine(30, "entry 1"),
      makeLogLine(30, "entry 2"),
      makeLogLine(30, "entry 3"),
      makeLogLine(30, "entry 4"),
    ];
    writeFileSync(join(tmpDir, "gateway-2026-05-04.jsonl"), lines.join("\n"));

    const res = await handleLogTail(
      makeReq("http://localhost:7830/v1/logs/tail?n=2"),
    );
    const body = (await res.json()) as { lines: unknown[]; truncated: boolean };

    expect(body.lines).toHaveLength(2);
    expect(body.truncated).toBe(true);
  });

  test("n=10 with 3 matching entries → truncated: false", async () => {
    tmpDir = makeLogDir();

    const lines = [
      makeLogLine(30, "entry 1"),
      makeLogLine(30, "entry 2"),
      makeLogLine(30, "entry 3"),
    ];
    writeFileSync(join(tmpDir, "gateway-2026-05-04.jsonl"), lines.join("\n"));

    const res = await handleLogTail(
      makeReq("http://localhost:7830/v1/logs/tail?n=10"),
    );
    const body = (await res.json()) as { lines: unknown[]; truncated: boolean };

    expect(body.lines).toHaveLength(3);
    expect(body.truncated).toBe(false);
  });

  test("multi-day: spans two files, returns 3 in chronological order", async () => {
    tmpDir = makeLogDir();

    // Yesterday file: 3 entries
    const yesterdayLines = [
      makeLogLine(30, "yesterday 1"),
      makeLogLine(30, "yesterday 2"),
      makeLogLine(30, "yesterday 3"),
    ];
    writeFileSync(
      join(tmpDir, "gateway-2026-05-03.jsonl"),
      yesterdayLines.join("\n"),
    );

    // Today file: 1 entry
    const todayLines = [makeLogLine(30, "today 1")];
    writeFileSync(
      join(tmpDir, "gateway-2026-05-04.jsonl"),
      todayLines.join("\n"),
    );

    const res = await handleLogTail(
      makeReq("http://localhost:7830/v1/logs/tail?n=3"),
    );
    const body = (await res.json()) as {
      lines: { msg: string }[];
      truncated: boolean;
    };

    expect(body.lines).toHaveLength(3);
    // Should span both files — newest-first collection, then reversed to chronological
    // With n=3, we want the 3 most recent: yesterday 3, yesterday 3... wait:
    // Files sorted newest-first: today (1 entry), yesterday (3 entries)
    // Collect reverse order: today 1, yesterday 3, yesterday 2 → stop at n+1=4
    // Actually we collect up to n+1=4 entries before stopping
    // today has 1 entry, then yesterday has 3 entries → total 4 → break after 4
    // truncated = 4 > 3 = true? Let's check the logic...
    // Actually we collect until collected.length >= n+1, so we need n+1=4 entries
    // today: 1 entry (total=1), yesterday: yesterday3(total=2), yesterday2(total=3), yesterday1(total=4) → break
    // truncated = 4 > 3 = true
    // lines = collected.slice(0,3) = [today1, yesterday3, yesterday2].reverse() = [yesterday2, yesterday3, today1]
    // Chronological: yesterday 2, yesterday 3, today 1
    expect(body.lines[0].msg).toBe("yesterday 2");
    expect(body.lines[1].msg).toBe("yesterday 3");
    expect(body.lines[2].msg).toBe("today 1");
  });

  test("n=1001 in querystring → returns successfully (clamped to 1000)", async () => {
    tmpDir = makeLogDir();

    writeFileSync(
      join(tmpDir, "gateway-2026-05-04.jsonl"),
      makeLogLine(30, "entry"),
    );

    const res = await handleLogTail(
      makeReq("http://localhost:7830/v1/logs/tail?n=1001"),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { lines: unknown[]; truncated: boolean };
    expect(body.lines).toHaveLength(1);
  });

  test("invalid level=INVALID → response status 400", async () => {
    tmpDir = makeLogDir();

    const res = await handleLogTail(
      makeReq("http://localhost:7830/v1/logs/tail?level=INVALID"),
    );

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Invalid level");
  });

  test("filesystem error: log dir resolves to a file path not a dir → returns gracefully", async () => {
    securityDir = mkdtempSync(join(tmpdir(), "gw-log-tail-test-"));
    process.env.GATEWAY_SECURITY_DIR = securityDir;
    // A FILE where the logs dir should be — readdirSync will throw ENOTDIR
    writeFileSync(join(securityDir, "logs"), "I am a file");
    tmpDir = join(securityDir, "logs");

    const res = await handleLogTail(
      makeReq("http://localhost:7830/v1/logs/tail"),
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ lines: [], truncated: false });
  });

  test("legacy .log fallback: pre-upgrade raw-JSON .log files still feed log-tail", async () => {
    tmpDir = makeLogDir();

    // Pre-upgrade: only a .log file exists (raw JSON, no .jsonl sidecar yet).
    // log-tail must still surface those entries so deploys don't blackhole
    // recent history.
    const lines = [
      makeLogLine(30, "legacy entry 1"),
      makeLogLine(40, "legacy warn"),
      makeLogLine(50, "legacy error"),
    ];
    writeFileSync(join(tmpDir, "gateway-2026-05-04.log"), lines.join("\n"));

    const res = await handleLogTail(
      makeReq("http://localhost:7830/v1/logs/tail?n=10"),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      lines: Array<{ msg: string; level: number }>;
      truncated: boolean;
    };
    expect(body.lines).toHaveLength(3);
    expect(body.lines.map((l) => l.msg)).toEqual([
      "legacy entry 1",
      "legacy warn",
      "legacy error",
    ]);
    expect(body.truncated).toBe(false);
  });

  test("mixed-format day: pretty .log lines fail to parse, JSONL entries still returned", async () => {
    tmpDir = makeLogDir();

    // Current-format day: pretty .log (multi-line, won't JSON.parse) + JSONL
    // sidecar. log-tail should pull entries from .jsonl and silently skip the
    // pretty lines via the existing parse-fail guard.
    writeFileSync(
      join(tmpDir, "gateway-2026-05-04.log"),
      [
        "[12:43:31.348] ERROR (gateway/5597 on host): [runtime-proxy] Upstream returned error",
        '    method: "POST"',
        "    status: 502",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(tmpDir, "gateway-2026-05-04.jsonl"),
      makeLogLine(50, "structured error"),
    );

    const res = await handleLogTail(
      makeReq("http://localhost:7830/v1/logs/tail?n=10"),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      lines: Array<{ msg: string }>;
    };
    expect(body.lines).toHaveLength(1);
    expect(body.lines[0].msg).toBe("structured error");
  });
});
