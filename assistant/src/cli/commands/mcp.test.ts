import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { Command } from "commander";
import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { useCliRequests } from "../../__tests__/requests-mock.js";
const ipc = useCliRequests();
let mockOpenInHostBrowserFn = mock((_url: string) => {});

mock.module("../lib/open-browser.js", () => ({
  openInHostBrowser: (url: string) => mockOpenInHostBrowserFn(url),
}));

const { registerMcpCommand } = await import("./mcp.js");

// ── Helpers ───────────────────────────────────────────────────────────

let testDataDir: string;

async function runMcp(
  subcommand: string,
  args: string[] = [],
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  process.exitCode = 0;

  const stdoutWrites: string[] = [];
  const stderrWrites: string[] = [];
  const origStderr = process.stderr.write;
  process.stderr.write = (chunk: unknown) => {
    stderrWrites.push(String(chunk));
    return true;
  };
  const origWrite = process.stdout.write.bind(process.stdout);
  const origExit = process.exit;

  // Capture process.stdout.write (used by --json output)
  process.stdout.write = (data: unknown) => {
    stdoutWrites.push(typeof data === "string" ? data : String(data));
    return true;
  };

  // Override process.exit to not kill the process
  const exitSignal = new Error("process.exit called");
  process.exit = (code): never => {
    if (code != null) {
      process.exitCode = Number(code);
    }
    throw exitSignal;
  };

  // Point workspace dir at the test data dir
  process.env.CADET_WORKSPACE_DIR = testDataDir;

  try {
    const program = new Command();
    program.exitOverride();
    registerMcpCommand(program);
    await program.parseAsync(["node", "cadet", "mcp", subcommand, ...args]);
  } catch (e: unknown) {
    // Commander exitOverride throws on parse errors
    if (e && typeof e === "object" && "exitCode" in e) {
      process.exitCode = z
        .looseObject({ exitCode: z.number() })
        .parse(e).exitCode;
    } else if (e !== exitSignal) {
      throw e;
    }
  } finally {
    process.stdout.write = origWrite;
    process.stderr.write = origStderr;
    process.exit = origExit;
  }

  const stdout = stdoutWrites.join("");
  const stderr = stderrWrites.join("");
  return { stdout, stderr, exitCode: process.exitCode ?? 0 };
}

async function runMcpList(args: string[] = []) {
  return runMcp("list", args);
}

async function runMcpAdd(name: string, args: string[]) {
  return runMcp("add", [name, ...args]);
}

async function runMcpRemove(name: string) {
  return runMcp("remove", [name]);
}

// ── Tests ─────────────────────────────────────────────────────────────

describe("assistant mcp list", () => {
  beforeAll(() => {
    testDataDir = join(
      tmpdir(),
      `cadet-mcp-cli-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDataDir, { recursive: true });
  });

  afterAll(() => {
    rmSync(testDataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    ipc.on(/^internal_mcp_/, () => ({
      ok: true,
      result: { servers: [] },
    }));
  });

  test("shows message when no MCP servers configured", async () => {
    const { stdout, exitCode } = await runMcpList();
    expect(exitCode).toBe(0);
    expect(stdout).toContain("No MCP servers configured");
  });

  test("lists configured servers", async () => {
    ipc.on(/^internal_mcp_/, () => ({
      ok: true,
      result: {
        servers: [
          {
            id: "test-server",
            status: "✓ Connected",
            transport: {
              type: "streamable-http",
              url: "https://example.com/mcp",
            },
          },
        ],
      },
    }));

    const { stdout, exitCode } = await runMcpList();
    expect(exitCode).toBe(0);
    expect(stdout).toContain("1 MCP server(s) configured");
    expect(stdout).toContain("test-server");
    expect(stdout).toContain("streamable-http");
    expect(stdout).toContain("https://example.com/mcp");
  });

  test("prints the status string from the list response", async () => {
    ipc.on(/^internal_mcp_/, () => ({
      ok: true,
      result: {
        servers: [
          {
            id: "error-server",
            status: "error",
            transport: { type: "sse", url: "https://example.com/sse" },
          },
        ],
      },
    }));

    const { stdout, exitCode } = await runMcpList();
    expect(exitCode).toBe(0);
    expect(stdout).toContain("error");
  });

  test("shows stdio command info", async () => {
    ipc.on(/^internal_mcp_/, () => ({
      ok: true,
      result: {
        servers: [
          {
            id: "stdio-server",
            status: "✓ Connected",
            transport: {
              type: "stdio",
              command: "npx",
              args: ["-y", "some-mcp-server"],
            },
          },
        ],
      },
    }));

    const { stdout, exitCode } = await runMcpList();
    expect(exitCode).toBe(0);
    expect(stdout).toContain("stdio-server");
    expect(stdout).toContain("stdio");
    expect(stdout).toContain("npx -y some-mcp-server");
  });

  test("--json outputs valid JSON", async () => {
    ipc.on(/^internal_mcp_/, () => ({
      ok: true,
      result: {
        servers: [
          {
            id: "json-server",
            status: "✓ Connected",
            transport: {
              type: "streamable-http",
              url: "https://example.com/mcp",
            },
          },
        ],
      },
    }));

    const { stdout, exitCode } = await runMcpList(["--json"]);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].id).toBe("json-server");
    expect(parsed[0].transport.url).toBe("https://example.com/mcp");
  });

  test("--json outputs empty array when no servers", async () => {
    const { stdout, exitCode } = await runMcpList(["--json"]);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed).toEqual([]);
  });
});

describe("assistant mcp add", () => {
  beforeAll(() => {
    testDataDir = join(
      tmpdir(),
      `cadet-mcp-add-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDataDir, { recursive: true });
  });

  afterAll(() => {
    rmSync(testDataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    ipc.on(/^internal_mcp_/, () => ({ ok: true, result: { added: true } }));
  });

  test("adds a streamable-http server", async () => {
    const { stdout, exitCode } = await runMcpAdd("test-http", [
      "-t",
      "streamable-http",
      "-u",
      "https://example.com/mcp",
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('Added MCP server "test-http"');

    // Verify IPC was called with correct params
    const addCall = ipc.lastCall("internal_mcp_add");
    expect(addCall).toBeDefined();
    const body = jsonObjectSchema.parse(
      jsonObjectSchema.parse(addCall!.params).body,
    );
    expect(body.name).toBe("test-http");
    expect(body.transportType).toBe("streamable-http");
    expect(body.url).toBe("https://example.com/mcp");
    expect(body).not.toHaveProperty("risk");
  });

  test("adds a stdio server with args", async () => {
    const { stdout, exitCode } = await runMcpAdd("test-stdio", [
      "-t",
      "stdio",
      "-c",
      "npx",
      "-a",
      "-y",
      "some-server",
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('Added MCP server "test-stdio"');

    const addCall = ipc.lastCall("internal_mcp_add");
    expect(addCall).toBeDefined();
    const body = jsonObjectSchema.parse(
      jsonObjectSchema.parse(addCall!.params).body,
    );
    expect(body.transportType).toBe("stdio");
    expect(body.command).toBe("npx");
    expect(body.args).toEqual(["-y", "some-server"]);
  });

  test("rejects duplicate server name via IPC error", async () => {
    ipc.on(/^internal_mcp_/, () => ({
      ok: false,
      error:
        'MCP server "existing" already exists. Remove it first with: assistant mcp remove existing',
    }));

    const { stderr } = await runMcpAdd("existing", [
      "-t",
      "sse",
      "-u",
      "https://other.com",
    ]);
    expect(stderr).toContain("already exists");
  });

  test("rejects stdio without --command via IPC error", async () => {
    ipc.on(/^internal_mcp_/, () => ({
      ok: false,
      error: "--command is required for stdio transport",
    }));

    const { stderr } = await runMcpAdd("bad-stdio", ["-t", "stdio"]);
    expect(stderr).toContain("--command is required");
  });

  test("rejects streamable-http without --url via IPC error", async () => {
    ipc.on(/^internal_mcp_/, () => ({
      ok: false,
      error: "--url is required for streamable-http transport",
    }));

    const { stderr } = await runMcpAdd("bad-http", ["-t", "streamable-http"]);
    expect(stderr).toContain("--url is required");
  });

  test("calls cliIpcCall with internal_mcp_add", async () => {
    ipc.on(/^internal_mcp_/, () => ({ ok: true, result: { added: true } }));

    await runMcpAdd("reload-test-server", [
      "-t",
      "sse",
      "-u",
      "https://example.com/sse",
    ]);

    const addCall = ipc.lastCall("internal_mcp_add");
    expect(addCall).toBeDefined();
  });
});

describe("assistant mcp remove", () => {
  beforeAll(() => {
    testDataDir = join(
      tmpdir(),
      `cadet-mcp-remove-test-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2)}`,
    );
    mkdirSync(testDataDir, { recursive: true });
  });

  afterAll(() => {
    rmSync(testDataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    ipc.on(/^internal_mcp_/, () => ({ ok: true, result: { removed: true } }));
  });

  test("removes an existing server", async () => {
    const { stdout, exitCode } = await runMcpRemove("my-server");
    expect(exitCode).toBe(0);
    expect(stdout).toContain('Removed MCP server "my-server"');

    const removeCall = ipc.lastCall("internal_mcp_remove");
    expect(removeCall).toBeDefined();
    const body = jsonObjectSchema.parse(
      jsonObjectSchema.parse(removeCall!.params).body,
    );
    expect(body.name).toBe("my-server");
  });

  test("errors when server does not exist", async () => {
    ipc.on(/^internal_mcp_/, () => ({
      ok: false,
      error: 'MCP server "nonexistent" not found.',
    }));

    const { stderr, exitCode } = await runMcpRemove("nonexistent");
    expect(exitCode).toBe(1);
    expect(stderr).toContain("not found");
  });
});

describe("assistant mcp reload", () => {
  beforeAll(() => {
    testDataDir = join(
      tmpdir(),
      `cadet-mcp-reload-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDataDir, { recursive: true });
  });

  afterAll(() => {
    rmSync(testDataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    ipc.on(/^internal_mcp_/, () => ({ ok: true }));
  });

  test("calls cliIpcCall with internal_mcp_reload", async () => {
    const { stdout } = await runMcp("reload");

    const reloadCall = ipc.lastCall("internal_mcp_reload");
    expect(reloadCall).toBeDefined();
    expect(reloadCall!.params).toEqual({ body: {} });
    expect(stdout).toContain("MCP reload signal sent");
  });

  test("warns but does not fail when daemon is unreachable", async () => {
    ipc.on(/^internal_mcp_/, () => ({
      ok: false,
      error: "Could not connect to assistant daemon",
    }));

    const { exitCode, stdout, stderr } = await runMcp("reload");

    expect(exitCode).toBe(0); // best-effort, not fatal
    expect(stdout).toContain("Could not signal reload");
    expect(stderr).toBe("");
  });
});

describe("assistant mcp auth — IPC path", () => {
  beforeAll(() => {
    testDataDir = join(
      tmpdir(),
      `cadet-mcp-auth-ipc-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDataDir, { recursive: true });
  });

  afterAll(() => {
    rmSync(testDataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    ipc.on(/^internal_mcp_/, () => ({
      ok: false,
      error: "Could not connect to assistant daemon. Is it running?",
    }));
    mockOpenInHostBrowserFn = mock((_url: string) => {});
    process.exitCode = 0;
  });

  test("mcp auth calls IPC internal_mcp_auth_start first", async () => {
    let ipcCallIndex = 0;
    ipc.on(/^internal_mcp_/, () => {
      ipcCallIndex++;
      if (ipcCallIndex === 1) {
        // start call
        return {
          ok: true,
          result: { auth_url: "https://auth.example.com", state: "srv" },
        };
      }
      // poll calls → complete
      return {
        ok: true,
        result: { status: "complete" },
      };
    });

    await runMcp("auth", ["srv"]);

    expect(ipc.calls()[0].method).toBe("internal_mcp_auth_start");
    expect(ipc.calls()[0].params).toEqual({
      body: { serverId: "srv" },
    });
    expect(mockOpenInHostBrowserFn).toHaveBeenCalledWith(
      "https://auth.example.com",
    );
  });

  test("IPC start returns ok=false (daemon unavailable) → exits 1 with helpful error", async () => {
    ipc.on(/^internal_mcp_/, () => ({
      ok: false,
      error: "Could not connect to assistant daemon. Is it running?",
    }));

    const { exitCode, stderr } = await runMcp("auth", ["srv"]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain("Is it running?");
  });

  test("IPC start returns ok=false (Unknown method) → exits 1 with helpful error", async () => {
    ipc.on(/^internal_mcp_/, () => ({
      ok: false,
      error: "Unknown method: internal_mcp_auth_start",
    }));

    const { exitCode, stderr } = await runMcp("auth", ["srv"]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain("Is it running?");
  });

  test("IPC start returns ok=false with a real daemon error → exits 1 without opening browser", async () => {
    ipc.on(/^internal_mcp_/, () => ({
      ok: false,
      error: "MCP server not configured for OAuth",
    }));

    await runMcp("auth", ["srv"]);

    expect(process.exitCode).toBe(1);
    expect(mockOpenInHostBrowserFn).not.toHaveBeenCalled();
    // Exactly one IPC call (the start) — no polling, no retry.
    expect(ipc.callCount()).toBe(1);
    expect(ipc.calls()[0].method).toBe("internal_mcp_auth_start");
  });

  test("polling complete → exits 0", async () => {
    let ipcCallIndex = 0;
    ipc.on(/^internal_mcp_/, () => {
      ipcCallIndex++;
      if (ipcCallIndex === 1) {
        return {
          ok: true,
          result: { auth_url: "https://auth.example.com", state: "srv" },
        };
      }
      return {
        ok: true,
        result: { status: "complete" },
      };
    });

    const { exitCode, stdout } = await runMcp("auth", ["srv"]);

    expect(exitCode).toBe(0);
    expect(stdout).toContain("Authentication successful");
  });

  test("polling error → exits 1 with error message", async () => {
    let ipcCallIndex = 0;
    ipc.on(/^internal_mcp_/, () => {
      ipcCallIndex++;
      if (ipcCallIndex === 1) {
        return {
          ok: true,
          result: { auth_url: "https://auth.example.com", state: "srv" },
        };
      }
      return {
        ok: true,
        result: { status: "error", error: "access_denied" },
      };
    });

    const { exitCode, stderr } = await runMcp("auth", ["srv"]);

    expect(exitCode).toBe(1);
    expect(stderr).toMatch(/cancelled|access_denied|OAuth failed/);
  });

  test("polling gets NotFoundError (daemon restarted) → exits 1 with helpful message immediately", async () => {
    let ipcCallIndex = 0;
    ipc.on(/^internal_mcp_/, () => {
      ipcCallIndex++;
      if (ipcCallIndex === 1) {
        return {
          ok: true,
          result: { auth_url: "https://auth.example.com", state: "srv" },
        };
      }
      // Daemon restarted — state lost
      return {
        ok: false,
        error: 'No active OAuth flow for server "srv"',
      };
    });

    const { exitCode, stderr } = await runMcp("auth", ["srv"]);

    expect(exitCode).toBe(1);
    expect(stderr).toMatch(/assistant may have restarted|OAuth flow was lost/);
  });

  test("IPC start returns ok=true with already_authenticated → exits 0 without OAuth flow", async () => {
    ipc.on(/^internal_mcp_/, () => ({
      ok: true,
      result: { auth_url: "", state: "srv", already_authenticated: true },
    }));

    const { exitCode, stdout } = await runMcp("auth", ["srv"]);

    expect(exitCode).toBe(0);
    expect(stdout).toContain("already authenticated");
    // Should not have opened the browser or started polling
    expect(mockOpenInHostBrowserFn).not.toHaveBeenCalled();
    expect(ipc.callCount()).toBe(1);
  });

  test("polling gets a non-notfound IPC error → exits 1 immediately with the error message", async () => {
    let ipcCallIndex = 0;
    ipc.on(/^internal_mcp_/, () => {
      ipcCallIndex++;
      if (ipcCallIndex === 1) {
        return {
          ok: true,
          result: { auth_url: "https://auth.example.com", state: "srv" },
        };
      }
      // Unexpected IPC error (not "No active OAuth flow")
      return {
        ok: false,
        error: "Internal server error during polling",
      };
    });

    const { exitCode, stderr } = await runMcp("auth", ["srv"]);

    expect(exitCode).toBe(1);
    expect(stderr).toMatch(/Internal server error during polling/);
    // Should fail fast — only 1 start call + 1 poll call, not the full timeout
    expect(ipc.callCount()).toBe(2);
  });
});
