/**
 * Behavioral parity tests for the email CLI commands.
 *
 * Exercises the CLI command against the real email route handlers with a
 * mocked CadetCloudClient, dispatching in-process: the CLI command's
 * `cliIpcCall` boundary is mocked to route through the same ROUTES registry
 * and error-envelope builder the daemon socket path uses. Validates that each
 * email subcommand:
 *   - sends the correct HTTP request to the cloud API
 *   - surfaces success responses to the CLI caller
 *   - surfaces platform errors to the CLI caller
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";

import { z } from "zod";

import { runAssistantCommandFull } from "../../cli/__tests__/run-assistant-command.js";

// ---------------------------------------------------------------------------
// Mock state — set up a controllable CadetCloudClient at module boundary
// ---------------------------------------------------------------------------

let mockFetchFn: (
  path: string,
  init?: RequestInit,
) => Promise<Response> = async () =>
  new Response(JSON.stringify({}), { status: 200 });

const mockAssistantId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

// Capture the real cloud module so the mock preserves its other exports
// (other modules in the graph import them dynamically).
const realCloudClient = await import("../../cloud/client.js");

mock.module("../../cloud/client.js", () => ({
  ...realCloudClient,
  CadetCloudClient: {
    create: async () => ({
      cloudAssistantId: mockAssistantId,
      fetch: (path: string, init?: RequestInit) => mockFetchFn(path, init),
    }),
  },
}));

// ---------------------------------------------------------------------------
// IPC boundary mock — dispatch in-process to the real route handlers
// ---------------------------------------------------------------------------

/**
 * When false, the shim behaves like a daemon that is down: the call fails
 * with a connect-shaped error and no status code (→ CLI exit 10).
 */
let ipcServerUp = true;

// Capture the dispatch seams before the mock replaces the boundary —
// importing from inside the factory deadlocks.
const { ROUTES: emailRoutes } =
  await import("../../runtime/routes/email-routes.js");
const { buildIpcErrorResponse } = await import("../assistant-server.js");
type DispatchArgs = Parameters<(typeof emailRoutes)[number]["handler"]>[number];

mock.module("../cli-client.js", () => {
  async function dispatch(
    method: string,
    params?: DispatchArgs,
  ): Promise<
    | { ok: true; result: unknown }
    | {
        ok: false;
        error: string;
        statusCode?: number;
        errorCode?: string;
        errorDetails?: unknown;
      }
  > {
    if (!ipcServerUp) {
      return {
        ok: false,
        error: "Gateway is not reachable over IPC: connect ENOENT",
      };
    }
    const route = emailRoutes.find((r) => r.operationId === method);
    if (!route) {
      return { ok: false, error: `Unknown method: ${method}` };
    }
    try {
      const result = await route.handler({
        body: params?.body,
        queryParams: params?.queryParams,
      });
      return { ok: true, result };
    } catch (err) {
      const env = buildIpcErrorResponse("email-test-req", err);
      return {
        ok: false,
        error: env.error ?? "Unknown error",
        statusCode: env.statusCode,
        errorCode: env.errorCode,
        errorDetails: env.errorDetails,
      };
    }
  }

  // The exit-code mapping is spelled out rather than imported: this factory
  // replaces the cli-client module, so importing it here would resolve to the
  // mock itself (same approach as run-assistant-command.ts).
  function exitCodeFromIpcResult(r: { statusCode?: number }): number {
    if (r.statusCode === undefined) {
      return 10;
    }
    if (r.statusCode >= 500) {
      return 3;
    }
    if (r.statusCode >= 400) {
      return 2;
    }
    return 1;
  }

  function exitFromIpcResult(r: {
    ok: boolean;
    error?: string;
    statusCode?: number;
  }): never {
    process.stderr.write((r.error ?? "Unknown error") + "\n");
    process.exit(exitCodeFromIpcResult(r));
  }

  return {
    cliIpcCall: async (method: string, params?: Record<string, unknown>) =>
      dispatch(method, params),
    cliIpcCallBinary: async () => {
      throw new Error("cliIpcCallBinary not exercised by these tests");
    },
    cliIpcCallStream: async () => {
      throw new Error("cliIpcCallStream not exercised by these tests");
    },
    exitFromIpcResult,
    exitCodeFromIpcResult,
  };
});

beforeEach(() => {
  process.exitCode = 0;
  ipcServerUp = true;
});

afterEach(() => {
  process.exitCode = 0;
  ipcServerUp = true;
  mockFetchFn = async () => new Response(JSON.stringify({}), { status: 200 });
});

// ---------------------------------------------------------------------------
// email register
// ---------------------------------------------------------------------------

test("register calls correct platform URL with username", async () => {
  let captured: { path: string; init?: RequestInit } | null = null;
  mockFetchFn = async (path, init) => {
    captured = { path, init };
    return new Response(
      JSON.stringify({
        id: "1",
        address: "mybot@example.com",
        created_at: "2026-01-01",
      }),
      { status: 201 },
    );
  };

  await runAssistantCommandFull("email", "register", "mybot");

  expect(captured).not.toBeNull();
  expect(captured!.path).toContain("/email-addresses/");
  expect(captured!.init?.method).toBe("POST");
  expect(JSON.parse(z.string().parse(captured!.init?.body))).toEqual({
    username: "mybot",
  });
  expect(process.exitCode).toBe(0);
});

test("register --json outputs structured response", async () => {
  mockFetchFn = async () =>
    new Response(
      JSON.stringify({
        id: "1",
        address: "support@example.com",
        created_at: "2026-01-01",
      }),
      { status: 201 },
    );

  const { stdout } = await runAssistantCommandFull(
    "email",
    "--json",
    "register",
    "support",
  );

  const parsed = JSON.parse(stdout.trim());
  expect(parsed.address).toBe("support@example.com");
  expect(process.exitCode).toBe(0);
});

test("register: platform error surfaces to CLI", async () => {
  mockFetchFn = async () =>
    new Response(
      JSON.stringify({
        assistant_id: ["This assistant already has an email address."],
      }),
      { status: 400 },
    );

  const { stdout } = await runAssistantCommandFull(
    "email",
    "--json",
    "register",
    "mybot",
  );

  expect(process.exitCode).not.toBe(0);
  const parsed = JSON.parse(stdout.trim());
  expect(parsed.error).toContain("already has an email address");
});

// ---------------------------------------------------------------------------
// email unregister
// ---------------------------------------------------------------------------

test("unregister --confirm calls delete on the registered address", async () => {
  let deleteCalled = false;
  mockFetchFn = async (path, init) => {
    if (path.includes("/email-addresses/") && !init?.method) {
      // list call
      return new Response(
        JSON.stringify({
          results: [{ id: "addr-1", address: "mybot@example.com" }],
        }),
        { status: 200 },
      );
    }
    if (init?.method === "DELETE") {
      deleteCalled = true;
      return new Response(null, { status: 204 });
    }
    return new Response("{}", { status: 200 });
  };

  const { stdout: _ } = await runAssistantCommandFull(
    "email",
    "unregister",
    "--confirm",
  );

  expect(deleteCalled).toBe(true);
  expect(process.exitCode).toBe(0);
});

test("unregister when no address registered → NotFoundError", async () => {
  mockFetchFn = async () =>
    new Response(JSON.stringify({ results: [] }), { status: 200 });

  const { stdout } = await runAssistantCommandFull(
    "email",
    "--json",
    "unregister",
    "--confirm",
  );

  expect(process.exitCode).not.toBe(0);
  const parsed = JSON.parse(stdout.trim());
  expect(parsed.error).toContain("No email address registered");
});

// ---------------------------------------------------------------------------
// email status
// ---------------------------------------------------------------------------

test("status --json displays address and usage", async () => {
  const ADDR_ID = "addr-001";
  mockFetchFn = async (path) => {
    if (path.includes("/status/")) {
      return new Response(
        JSON.stringify({
          address: "mybot@example.com",
          status: "active",
          created_at: "2026-01-01",
          usage: {
            sent_today: 1,
            daily_limit: 100,
            received_today: 2,
            sent_this_month: 5,
            received_this_month: 7,
          },
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        results: [{ id: ADDR_ID, address: "mybot@example.com" }],
      }),
      { status: 200 },
    );
  };

  const { stdout } = await runAssistantCommandFull("email", "--json", "status");

  const parsed = JSON.parse(stdout.trim());
  expect(parsed.address).toBe("mybot@example.com");
  expect(process.exitCode).toBe(0);
});

// ---------------------------------------------------------------------------
// email download
// ---------------------------------------------------------------------------

test("download --json returns message metadata", async () => {
  mockFetchFn = async () =>
    new Response(
      JSON.stringify({
        id: "msg-001",
        subject: "Hello",
      }),
      { status: 200 },
    );

  const { stdout } = await runAssistantCommandFull(
    "email",
    "--json",
    "download",
    "msg-001",
  );

  const parsed = JSON.parse(stdout.trim());
  expect(parsed.id).toBe("msg-001");
  expect(process.exitCode).toBe(0);
});

test("download: not found returns error", async () => {
  mockFetchFn = async () =>
    new Response(JSON.stringify({ detail: "Not found" }), { status: 404 });

  const { stdout } = await runAssistantCommandFull(
    "email",
    "--json",
    "download",
    "msg-bad",
  );

  expect(process.exitCode).not.toBe(0);
  const parsed = JSON.parse(stdout.trim());
  expect(parsed.error).toBeTruthy();
});

// ---------------------------------------------------------------------------
// email send
// ---------------------------------------------------------------------------

test("send --json returns delivery_id", async () => {
  mockFetchFn = async (path) => {
    if (path.includes("/email-addresses/")) {
      return new Response(
        JSON.stringify({
          results: [{ id: "addr-1", address: "mybot@example.com" }],
        }),
        { status: 200 },
      );
    }
    // send endpoint
    return new Response(
      JSON.stringify({ delivery_id: "del_abc123", status: "accepted" }),
      { status: 200 },
    );
  };

  const { stdout } = await runAssistantCommandFull(
    "email",
    "--json",
    "send",
    "user@example.com",
    "-s",
    "Test",
    "-b",
    "Hello",
  );

  const parsed = JSON.parse(stdout.trim());
  expect(parsed.delivery_id).toBe("del_abc123");
  expect(process.exitCode).toBe(0);
});

test("send --attach reads the file and forwards base64 attachments to the cloud", async () => {
  const dir = mkdtempSync(join(tmpdir(), "email-attach-"));
  const filePath = join(dir, "report.pdf");
  const fileBytes = "pdf-bytes-here";
  writeFileSync(filePath, fileBytes);

  let sendBody: Record<string, unknown> | null = null;
  mockFetchFn = async (path, init) => {
    if (path.includes("/email-addresses/")) {
      return new Response(
        JSON.stringify({
          results: [{ id: "addr-1", address: "mybot@example.com" }],
        }),
        { status: 200 },
      );
    }
    // send endpoint — capture the forwarded payload
    sendBody = JSON.parse(z.string().parse(init?.body));
    return new Response(
      JSON.stringify({ delivery_id: "del_attach", status: "accepted" }),
      { status: 200 },
    );
  };

  try {
    await runAssistantCommandFull(
      "email",
      "--json",
      "send",
      "user@example.com",
      "-s",
      "Report",
      "-b",
      "Attached",
      "--attach",
      filePath,
    );

    expect(sendBody).not.toBeNull();
    expect(sendBody!.attachments).toEqual([
      {
        filename: "report.pdf",
        content_type: "application/pdf",
        content: Buffer.from(fileBytes).toString("base64"),
      },
    ]);
    expect(process.exitCode).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("send with a missing --attach path fails without calling the cloud", async () => {
  let sendCalled = false;
  mockFetchFn = async (path) => {
    if (path.includes("/email-addresses/")) {
      return new Response(
        JSON.stringify({
          results: [{ id: "addr-1", address: "mybot@example.com" }],
        }),
        { status: 200 },
      );
    }
    sendCalled = true;
    return new Response(
      JSON.stringify({ delivery_id: "x", status: "accepted" }),
      { status: 200 },
    );
  };

  await runAssistantCommandFull(
    "email",
    "--json",
    "send",
    "user@example.com",
    "-s",
    "Report",
    "-b",
    "Attached",
    "--attach",
    join(tmpdir(), "does-not-exist-xyz.pdf"),
  );

  expect(process.exitCode).not.toBe(0);
  expect(sendCalled).toBe(false);
});

test("send: 402 billing error surfaces", async () => {
  mockFetchFn = async (path) => {
    if (path.includes("/email-addresses/")) {
      return new Response(
        JSON.stringify({
          results: [{ id: "addr-1", address: "mybot@example.com" }],
        }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 402 });
  };

  const { stdout } = await runAssistantCommandFull(
    "email",
    "--json",
    "send",
    "user@example.com",
    "-s",
    "Test",
    "-b",
    "Body",
  );

  expect(process.exitCode).not.toBe(0);
  const parsed = JSON.parse(stdout.trim());
  expect(parsed.error).toContain("balance");
});

// ---------------------------------------------------------------------------
// email attachment --list
// ---------------------------------------------------------------------------

test("attachment --list --json returns attachments", async () => {
  const atts = [
    {
      id: "att-001",
      filename: "file.pdf",
      content_type: "application/pdf",
      size_bytes: 100_000,
      content_id: "",
      created_at: "2026-04-05T12:00:00Z",
    },
  ];
  mockFetchFn = async () =>
    new Response(JSON.stringify({ results: atts }), { status: 200 });

  const { stdout } = await runAssistantCommandFull(
    "email",
    "--json",
    "attachment",
    "msg-001",
    "--list",
  );

  const parsed = JSON.parse(stdout.trim());
  expect(parsed.results).toHaveLength(1);
  expect(parsed.results[0].filename).toBe("file.pdf");
  expect(process.exitCode).toBe(0);
});

// ---------------------------------------------------------------------------
// list-endpoint failure tests (platform 5xx must not masquerade as "no address")
// ---------------------------------------------------------------------------

test("unregister: list-endpoint 500 surfaces platform error", async () => {
  mockFetchFn = async () =>
    new Response(JSON.stringify({ detail: "Internal server error" }), {
      status: 500,
    });

  const { stdout } = await runAssistantCommandFull(
    "email",
    "--json",
    "unregister",
    "--confirm",
  );

  expect(process.exitCode).not.toBe(0);
  const parsed = JSON.parse(stdout.trim());
  expect(parsed.error).toContain("500");
  expect(parsed.error).not.toContain("No email address registered");
});

test("status: list-endpoint 500 surfaces platform error", async () => {
  mockFetchFn = async () =>
    new Response(JSON.stringify({ detail: "Internal server error" }), {
      status: 500,
    });

  const { stdout } = await runAssistantCommandFull("email", "--json", "status");

  expect(process.exitCode).not.toBe(0);
  const parsed = JSON.parse(stdout.trim());
  expect(parsed.error).toContain("500");
  expect(parsed.error).not.toContain("No email address registered");
});

test("send: list-endpoint 500 surfaces platform error", async () => {
  mockFetchFn = async () =>
    new Response(JSON.stringify({ detail: "Internal server error" }), {
      status: 500,
    });

  const { stdout } = await runAssistantCommandFull(
    "email",
    "--json",
    "send",
    "user@example.com",
    "-s",
    "Test",
    "-b",
    "Body",
  );

  expect(process.exitCode).not.toBe(0);
  const parsed = JSON.parse(stdout.trim());
  expect(parsed.error).toContain("500");
  expect(parsed.error).not.toContain("No email address registered");
});

// ---------------------------------------------------------------------------
// daemon-down scenario
// ---------------------------------------------------------------------------

test("daemon-down scenario: no IPC server → exit 10", async () => {
  // The IPC boundary is mocked in-process (see the mock above): there is no
  // real server to stop — flipping the shim's flag IS the daemon going down.
  // `status` no longer rides IPC (it invokes the cloud client directly,
  // #1258), so the daemon-down contract is exercised on `list`, which still
  // dials the daemon: the connect-shaped failure carries no status code,
  // and the CLI maps that to exit 10.
  ipcServerUp = false;

  const { stdout } = await runAssistantCommandFull("email", "--json", "list");

  expect(process.exitCode).toBe(10);
  // JSON error should still be written to stdout in --json mode
  const parsed = JSON.parse(stdout.trim());
  expect(parsed.error).toBeTruthy();
});
