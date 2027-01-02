import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

// ── Native function mocks (the single shared implementation) ──────────────────
type ListFn = (query: unknown) => Promise<{
  invites: Array<Record<string, unknown>>;
}>;
let listInvitesNativeMock: ReturnType<typeof mock<ListFn>> = mock(async () => ({
  invites: [],
}));

const actualProxyModule =
  await import("../http/routes/contacts-control-plane-proxy.js");

mock.module("../http/routes/contacts-control-plane-proxy.js", () => ({
  ...actualProxyModule,
  listInvitesNative: (...args: Parameters<ListFn>) =>
    listInvitesNativeMock(...args),
}));

// ContactStore backs the voice-invite routes; stub it so importing the module
// never opens a real DB.
mock.module("./db/contact-store.js", () => ({
  ContactStore: class MockContactStore {},
}));

const { inviteRoutes } = await import("./invite-handlers.js");
const { buildErrorResponse, buildProtocolErrorResponse, GatewayIpcServer } =
  await import("./server.js");

function route(method: string) {
  const found = inviteRoutes.find((r) => r.method === method);
  if (!found) throw new Error(`route not registered: ${method}`);
  return found;
}

beforeEach(() => {
  listInvitesNativeMock = mock(async () => ({ invites: [] }));
});

describe("buildErrorResponse — typed-error envelope preservation", () => {
  // Mirrors InviteNativeError / IpcHandlerError: both carry
  // `statusCode: number` + `code: string`. The server duck-types these so any
  // such typed error preserves its status/code over the IPC wire.
  class TypedError extends Error {
    readonly statusCode: number;
    readonly code: string;
    constructor(message: string, statusCode: number, code: string) {
      super(message);
      this.statusCode = statusCode;
      this.code = code;
    }
  }

  test("includes statusCode + errorCode for a typed error (404)", () => {
    const err = new TypedError("Contact not found", 404, "NOT_FOUND");
    const res = buildErrorResponse("req-1", err);
    expect(res).toEqual({
      id: "req-1",
      error: String(err),
      statusCode: 404,
      errorCode: "NOT_FOUND",
    });
  });

  test("includes statusCode + errorCode for a 400 user-error", () => {
    const err = new TypedError("Invite expired", 400, "INVALID_INVITE");
    const res = buildErrorResponse("req-2", err);
    expect(res.statusCode).toBe(400);
    expect(res.errorCode).toBe("INVALID_INVITE");
    expect(res.error).toBe(String(err));
  });

  test("mirrors a structured `details` payload into errorDetails", () => {
    const err = Object.assign(new TypedError("Conflict", 409, "CONFLICT"), {
      details: { reason: "already_revoked" },
    });
    const res = buildErrorResponse("req-3", err);
    expect(res.errorDetails).toEqual({ reason: "already_revoked" });
  });

  test("plain Error serializes as just { id, error } — no spurious fields", () => {
    const res = buildErrorResponse("req-4", new Error("boom"));
    expect(res).toEqual({ id: "req-4", error: "Error: boom" });
    expect("statusCode" in res).toBe(false);
    expect("errorCode" in res).toBe(false);
    expect("errorDetails" in res).toBe(false);
  });

  test("ignores non-numeric statusCode / non-string code (backward compatible)", () => {
    const err = Object.assign(new Error("weird"), {
      statusCode: "503",
      code: 42,
    });
    const res = buildErrorResponse("req-5", err);
    expect(res).toEqual({ id: "req-5", error: "Error: weird" });
  });
});

describe("buildProtocolErrorResponse — early-return validation envelope", () => {
  test("stamps statusCode + errorCode while preserving the error string", () => {
    const res = buildProtocolErrorResponse(
      "req-1",
      "Invalid params: bad",
      400,
      "BAD_REQUEST",
    );
    expect(res).toEqual({
      id: "req-1",
      error: "Invalid params: bad",
      statusCode: 400,
      errorCode: "BAD_REQUEST",
    });
  });

  test("supports a 404 for unknown methods", () => {
    const res = buildProtocolErrorResponse(
      "req-2",
      "Unknown method: nope",
      404,
      "UNKNOWN_METHOD",
    );
    expect(res.statusCode).toBe(404);
    expect(res.errorCode).toBe("UNKNOWN_METHOD");
  });
});

describe("GatewayIpcServer — protocol/validation errors carry status codes", () => {
  // Drive the server through a real Unix-domain-socket round-trip so the
  // early-return validation paths (Invalid JSON / missing fields / unknown
  // method / Zod rejection) are exercised exactly as the daemon relay hits
  // them. The relay maps `statusCode` → RouteError, so these must NOT be 500.
  let server: InstanceType<typeof GatewayIpcServer>;
  let socketDir: string;
  let prevEnv: string | undefined;

  async function rpc(line: string): Promise<Record<string, unknown>> {
    const { connect } = await import("node:net");
    return await new Promise((resolve, reject) => {
      const sock = connect(server.getSocketPath());
      let buf = "";
      sock.on("connect", () => sock.write(line + "\n"));
      sock.on("data", (chunk) => {
        buf += chunk.toString();
        const nl = buf.indexOf("\n");
        if (nl !== -1) {
          sock.end();
          resolve(JSON.parse(buf.slice(0, nl)));
        }
      });
      sock.on("error", reject);
    });
  }

  beforeEach(async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    socketDir = mkdtempSync(join(tmpdir(), "cadet-ipc-test-"));
    prevEnv = process.env.GATEWAY_IPC_SOCKET_DIR;
    process.env.GATEWAY_IPC_SOCKET_DIR = socketDir;
    // Disable the watchdog so the test has a single deterministic listener.
    server = new GatewayIpcServer();
    // Watchdog disabled before start — see guardian-request-routes.test.ts.
    (
      server as unknown as { watchdog: { intervalMs: number } }
    ).watchdog.intervalMs = 0;
    server.start();
    // Wait for the listener to bind.
    const { existsSync } = await import("node:fs");
    for (let i = 0; i < 100 && !existsSync(server.getSocketPath()); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
  });

  afterEach(async () => {
    server.stop();
    if (prevEnv === undefined) delete process.env.GATEWAY_IPC_SOCKET_DIR;
    else process.env.GATEWAY_IPC_SOCKET_DIR = prevEnv;
    const { rmSync } = await import("node:fs");
    rmSync(socketDir, { recursive: true, force: true });
  });

  test("Zod schema rejection → 400 BAD_REQUEST + 'Invalid params'", async () => {
    const res = await rpc(
      JSON.stringify({
        id: "r1",
        method: "invites_list",
        params: { status: 123 },
      }),
    );
    expect(res.id).toBe("r1");
    expect(res.statusCode).toBe(400);
    expect(res.errorCode).toBe("BAD_REQUEST");
    expect(String(res.error)).toContain("Invalid params");
    expect(listInvitesNativeMock).not.toHaveBeenCalled();
  });

  test.each(["invites_create", "invites_revoke", "invites_redeem"])(
    "%s is unavailable over Gateway IPC",
    async (method) => {
      const res = await rpc(JSON.stringify({ id: "r2", method, params: {} }));
      expect(res.statusCode).toBe(404);
      expect(res.errorCode).toBe("UNKNOWN_METHOD");
    },
  );

  test("unknown method → 404 UNKNOWN_METHOD", async () => {
    const res = await rpc(
      JSON.stringify({ id: "r3", method: "does_not_exist" }),
    );
    expect(res.statusCode).toBe(404);
    expect(res.errorCode).toBe("UNKNOWN_METHOD");
    expect(String(res.error)).toContain("Unknown method");
  });

  test("invalid JSON → 400 BAD_REQUEST", async () => {
    const res = await rpc("{not json");
    expect(res.statusCode).toBe(400);
    expect(res.errorCode).toBe("BAD_REQUEST");
    expect(res.error).toBe("Invalid JSON");
  });

  test("missing 'id'/'method' → 400 BAD_REQUEST", async () => {
    const res = await rpc(JSON.stringify({ id: "r5" }));
    expect(res.statusCode).toBe(400);
    expect(res.errorCode).toBe("BAD_REQUEST");
    expect(res.error).toBe("Missing 'id' or 'method' field");
  });
});

describe("invite IPC routes registration", () => {
  test("registers only listing and live-call voice methods", () => {
    expect(inviteRoutes.map((route) => route.method).sort()).toEqual([
      "get_active_voice_invite",
      "invites_list",
      "redeem_voice_invite",
    ]);
  });

  test("every route carries a Zod param schema", () => {
    for (const entry of inviteRoutes) {
      expect(entry.schema).toBeDefined();
    }
  });
});

describe("invites_list", () => {
  test("accepts an empty filter and returns { invites }", async () => {
    listInvitesNativeMock = mock(async () => ({
      invites: [{ id: "inv_1" }],
    }));
    const r = route("invites_list");
    expect(r.schema?.safeParse({}).success).toBe(true);

    const result = await r.handler({});
    expect(result).toEqual({ invites: [{ id: "inv_1" }] });
    expect(listInvitesNativeMock).toHaveBeenCalledTimes(1);
  });

  test("accepts omitted params (no-filter list) and calls native with {}", async () => {
    listInvitesNativeMock = mock(async () => ({
      invites: [{ id: "inv_1" }],
    }));
    const r = route("invites_list");
    // The daemon relay's `ipcCallPersistent("invites_list")` sends no params,
    // so the server validates `undefined` against the schema before the handler.
    expect(r.schema?.safeParse(undefined).success).toBe(true);

    const result = await r.handler(undefined);
    expect(result).toEqual({ invites: [{ id: "inv_1" }] });
    expect(listInvitesNativeMock).toHaveBeenCalledTimes(1);
    expect(listInvitesNativeMock.mock.calls[0][0]).toEqual({});
  });

  test("passes sourceChannel + status through to the native function", async () => {
    const r = route("invites_list");
    expect(
      r.schema?.safeParse({ sourceChannel: "telegram", status: "active" })
        .success,
    ).toBe(true);
    await r.handler({ sourceChannel: "telegram", status: "active" });
    expect(listInvitesNativeMock.mock.calls[0][0]).toEqual({
      sourceChannel: "telegram",
      status: "active",
    });
  });

  test("rejects a non-string status param", () => {
    expect(route("invites_list").schema?.safeParse({ status: 5 }).success).toBe(
      false,
    );
  });
});
