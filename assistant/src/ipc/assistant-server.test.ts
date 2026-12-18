import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { IpcConnectError } from "@mycadet/gateway-client/ipc-client";
import { z } from "zod";

import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import {
  beginShutdown,
  resetReadinessForTest,
  setDbMigrating,
  setDbMigrationFailed,
  setDbReady,
} from "../daemon/daemon-readiness.js";
import { assistantEventHub } from "../runtime/assistant-event-hub.js";
import * as identity from "../runtime/local-actor-identity.js";
import { ROUTES } from "../runtime/routes/client-routes.js";
import {
  RouteError,
  UnprocessableEntityError,
} from "../runtime/routes/errors.js";
import { RouteResponse } from "../runtime/routes/types.js";
import {
  AssistantIpcServer,
  buildIpcErrorResponse,
  buildReadinessGateResponse,
  injectLocalActorHeader,
  type IpcResponse,
  planIpcResult,
  startCliIpcServer,
} from "./assistant-server.js";
import { cliIpcCall } from "./cli-client.js";
import { ensureSocketPathFree } from "./socket-cleanup.js";
import { resolveIpcSocketPath } from "./socket-path.js";
/**
 * `injectLocalActorHeader` resolves the IPC caller's identity. Routes that
 * elevate trust gate on `"local"`, so a gateway-proxied remote request must
 * never resolve to `local`, even when it arrives with no verified principal
 * header (e.g. `runtimeProxyRequireAuth` disabled). The
 * `x-cadet-proxy-server: ipc` marker (forwarded by the gateway, never sent by
 * a direct CLI) distinguishes the two.
 *
 * The transport verifies no subject and serves no wire-exact URL, so the two
 * fields that carry those (`x-cadet-subject`, `rawUrl`) are dropped rather
 * than passed through from a caller that can reach the socket.
 */

const SPOOFED_SUBJECT = "local:self:oauth-proxy.stripe_link";

describe("injectLocalActorHeader principal resolution", () => {
  test("a forwarded verified principal wins", () => {
    const out = injectLocalActorHeader({
      headers: { "x-cadet-principal-type": "actor" },
    });
    expect(out.headers?.["x-cadet-principal-type"]).toBe("actor");
  });

  test("gateway-proxied IPC with no principal resolves to svc_gateway, not local", () => {
    const out = injectLocalActorHeader({
      headers: { "x-cadet-proxy-server": "ipc" },
    });
    expect(out.headers?.["x-cadet-principal-type"]).toBe("svc_gateway");
  });

  test("a direct IPC caller (no proxy marker, no principal) defaults to local", () => {
    const out = injectLocalActorHeader({ headers: {} });
    expect(out.headers?.["x-cadet-principal-type"]).toBe("local");
  });
});

describe("injectLocalActorHeader identity sanitation", () => {
  test("drops a caller-supplied x-cadet-subject", () => {
    const out = injectLocalActorHeader({
      headers: { "x-cadet-subject": SPOOFED_SUBJECT },
    });
    expect(out.headers?.["x-cadet-subject"]).toBeUndefined();
  });

  test("drops the subject a gateway-proxied caller forwards", () => {
    const out = injectLocalActorHeader({
      headers: {
        "x-cadet-proxy-server": "ipc",
        "x-cadet-subject": SPOOFED_SUBJECT,
      },
    });
    expect(out.headers?.["x-cadet-subject"]).toBeUndefined();
  });

  test("drops a caller-supplied rawUrl", () => {
    const out = injectLocalActorHeader({
      rawUrl: { pathname: "/v1/oauth/proxy/stripe_link/v1/charges" },
    });
    expect(out.rawUrl).toBeUndefined();
  });

  test("leaves the caller's other params alone", () => {
    const out = injectLocalActorHeader({
      pathParams: { provider: "stripe_link" },
      queryParams: { limit: "1" },
    });
    expect(out.pathParams).toEqual({ provider: "stripe_link" });
    expect(out.queryParams).toEqual({ limit: "1" });
  });
});

test("CLI IPC rejects a duplicate daemon and releases its socket on task shutdown", async () => {
  const { path } = resolveIpcSocketPath("assistant");
  const stop = await startCliIpcServer();
  try {
    await expect(startCliIpcServer()).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
  } finally {
    stop();
  }
  await ensureSocketPathFree(path);
});

/**
 * Unit tests for how the IPC transport classifies binary or streaming handler
 * results.
 *
 * A `RouteResponse` (or a bare `Uint8Array` / `ReadableStream` / `Blob`)
 * wraps raw bytes that can't be carried as a JSON `result` field. Rather than
 * silently serialize the body into garbage, the server reports a structured
 * `BINARY_UNSUPPORTED_OVER_IPC` error; the gateway IPC proxy uses that signal
 * to fall back to the HTTP proxy, which streams binary responses correctly.
 */

/**
 * Drive `planIpcResult` — the pure classification `sendResult` dispatches on —
 * and return the JSON envelope it would serialize over the wire.
 */
function captureSendResult(value: unknown): Record<string, unknown> {
  const plan = planIpcResult("req-1", value);
  if (plan.kind !== "json" && plan.kind !== "binary-unsupported") {
    throw new Error(`unexpected plan kind: ${plan.kind}`);
  }
  return jsonObjectSchema.parse(plan.envelope);
}

describe("AssistantIpcServer result classification", () => {
  test("a binary RouteResponse is reported as BINARY_UNSUPPORTED_OVER_IPC", () => {
    const env = captureSendResult(
      new RouteResponse(new Uint8Array([137, 80, 78, 71]), {
        "content-type": "image/png",
      }),
    );

    expect(env.id).toBe("req-1");
    expect(env.statusCode).toBe(421);
    expect(env.errorCode).toBe("BINARY_UNSUPPORTED_OVER_IPC");
    // The binary body must never be JSON-serialized into a `result` field.
    expect("result" in env).toBe(false);
  });

  test("a bare Uint8Array result is also reported as unsupported", () => {
    const env = captureSendResult(new Uint8Array([1, 2, 3]));

    expect(env.errorCode).toBe("BINARY_UNSUPPORTED_OVER_IPC");
    expect("result" in env).toBe(false);
  });

  test("a plain JSON result still serializes into `result`", () => {
    const env = captureSendResult({ ok: true, count: 2 });

    expect(env.result).toEqual({ ok: true, count: 2 });
    expect(env.errorCode).toBeUndefined();
  });

  test("streaming and binary-ok plans route to their send paths", () => {
    // The planner must still classify these for sendResult's dispatcher —
    // they are asserted for kind only; the send paths are covered by the
    // socket-level suites.
    const streaming = planIpcResult("r", {
      stream: new ReadableStream<Uint8Array>(),
      headers: { "content-type": "text/plain" },
    });
    expect(streaming.kind).toBe("streaming");
    const binary = planIpcResult("r", {
      binary: new Uint8Array([1]),
      headers: {},
    });
    expect(binary.kind).toBe("binary");
    if (binary.kind !== "binary") {
      throw new Error("expected binary plan");
    }
    expect(binary.envelope.headers?.["content-length"]).toBe("1");
  });
});

/**
 * Unit tests for the IPC transport's DB migration readiness gate.
 *
 * Migrations run asynchronously during daemon startup, so the IPC server can be
 * answering before the schema exists. ORM-touching methods must be refused with
 * a retryable 503 while migrations run/fail; exempt methods (health/healthz/ps/
 * $cancel) must stay answerable so the gateway can poll `health` to observe
 * readiness (see gateway/src/post-assistant-ready.ts). This mirrors the HTTP
 * gate covered by src/daemon/daemon-readiness.test.ts.
 */

function gate(method: string): IpcResponse | null {
  return buildReadinessGateResponse(method, "req-1");
}

describe("AssistantIpcServer DB migration readiness gate", () => {
  afterEach(() => {
    // Readiness is process-global module state; restore the ready default so it
    // does not leak into other tests.
    resetReadinessForTest();
  });

  test("rejects new work during shutdown but permits cancellation", () => {
    beginShutdown();
    expect(gate("routes_worker_start")?.statusCode).toBe(503);
    expect(gate("$cancel")).toBeNull();
  });

  test("refuses ORM-touching methods with a retryable 503 while migrating", () => {
    setDbMigrating();
    const response = gate("db_proxy");

    expect(response).not.toBeNull();
    expect(response?.id).toBe("req-1");
    expect(response?.statusCode).toBe(503);
    expect(response?.errorCode).toBe("DB_MIGRATIONS_UNAVAILABLE");
    expect(response?.error).toContain("running");
    expect(response?.errorDetails).toMatchObject({
      ready: false,
      state: "running",
    });
  });

  test("refuses ORM-touching methods when migrations have failed", () => {
    setDbMigrationFailed(new Error("boom"));
    const response = gate("get_conversations");

    expect(response?.statusCode).toBe(503);
    expect(response?.errorCode).toBe("DB_MIGRATIONS_UNAVAILABLE");
    expect(response?.errorDetails).toMatchObject({
      ready: false,
      state: "failed",
    });
  });

  test("allows all methods once migrations are ready", () => {
    setDbReady(true);
    expect(gate("db_proxy")).toBeNull();
    expect(gate("get_conversations")).toBeNull();
  });

  test("exempt methods stay answerable while migrating", () => {
    setDbMigrating();
    // health/healthz let the gateway observe readiness; $cancel/ps never read
    // the DB; debug_database is the in-memory failed-migration report. All must
    // bypass the gate even mid-migration.
    for (const method of [
      "health",
      "healthz",
      "ps",
      "$cancel",
      "debug_database",
    ]) {
      expect(gate(method)).toBeNull();
    }
  });

  test("debug_database stays answerable when migrations have failed", () => {
    setDbMigrationFailed(new Error("boom"), {
      failedMigrations: [{ name: "flakyStep", error: "transient failure" }],
    });
    expect(gate("debug_database")).toBeNull();
    expect(gate("get_conversations")?.statusCode).toBe(503);
  });

  test("migration-repair surface is allowed only in the failed state", () => {
    // Rollback is the remedy for failed migrations — gating them in
    // that state would make recovery impossible (the upgrade CLI's
    // rollback/restore path). While migrations are merely RUNNING they stay
    // gated: a rollback would race the in-flight migration runner.
    setDbMigrating();
    expect(gate("admin_rollbackmigrations_post")?.statusCode).toBe(503);

    setDbMigrationFailed(new Error("boom"));
    expect(gate("admin_rollbackmigrations_post")).toBeNull();
    // Everything else stays gated in the failed state.
    expect(gate("db_proxy")?.statusCode).toBe(503);
  });
});

/**
 * Unit tests for the IPC error envelope built from `RouteError` instances.
 *
 * Asserts that the server's error-envelope builder forwards the full
 * `RouteError` shape — including the `details` field — into the IPC response
 * envelope so IPC clients (e.g. gateway→daemon) receive the same structured
 * payload as HTTP clients (e.g. `version_incompatible` migration imports).
 */

describe("AssistantIpcServer error envelope", () => {
  test("forwards RouteError message, statusCode, and code", () => {
    const err = new RouteError("boom", "BOOM", 418);
    const response = buildIpcErrorResponse("req-1", err);

    expect(response.id).toBe("req-1");
    expect(response.error).toBe("boom");
    expect(response.statusCode).toBe(418);
    expect(response.errorCode).toBe("BOOM");
    expect(response.errorDetails).toBeUndefined();
  });

  test("forwards RouteError.details into errorDetails when present", () => {
    const details = {
      reason: "version_incompatible" as const,
      bundle_compat: { engineMin: "0.7.0" },
      runtime_version: "0.6.0",
    };
    const err = new UnprocessableEntityError(
      "incompatible bundle version",
      details,
    );

    const response = buildIpcErrorResponse("req-1", err);

    expect(response.errorCode).toBe("UNPROCESSABLE_ENTITY");
    expect(response.statusCode).toBe(422);
    expect(response.errorDetails).toEqual(details);
  });

  test("omits errorDetails when RouteError has no details", () => {
    const err = new UnprocessableEntityError("plain validation failure");

    const response = buildIpcErrorResponse("req-1", err);

    expect(response.errorCode).toBe("UNPROCESSABLE_ENTITY");
    // `errorDetails` must be omitted entirely (not `undefined` value) so the
    // serialized JSON envelope stays minimal.
    expect("errorDetails" in response).toBe(false);
  });

  test("non-RouteError errors are stringified into `error`", () => {
    const response = buildIpcErrorResponse("req-1", new Error("raw"));

    expect(response.error).toBe("Error: raw");
    expect(response.errorCode).toBeUndefined();
    expect(response.errorDetails).toBeUndefined();
  });

  test("IpcConnectError surfaces as 503 SERVICE_UNAVAILABLE", () => {
    const response = buildIpcErrorResponse(
      "req-1",
      new IpcConnectError("connect ENOENT /path/to/assistant.sock"),
    );

    expect(response.statusCode).toBe(503);
    expect(response.errorCode).toBe("SERVICE_UNAVAILABLE");
  });
});

for (const cancelOnDisconnect of [true, false]) {
  test(`timed-out IPC request cancels its action only when opted in: ${cancelOnDisconnect}`, async () => {
    setDbReady(true);
    const server = new AssistantIpcServer();
    const methods = server["methods"];
    const setup = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<void>();
    let signal: AbortSignal | undefined;
    let actions = 0;
    methods.set("test_browser_setup", async (args) => {
      signal = args.abortSignal;
      await setup.promise;
      if (!signal?.aborted) {
        actions++;
      }
      completed.resolve();
      return { ok: true };
    });
    await server.start();
    try {
      const result = await cliIpcCall(
        "test_browser_setup",
        {},
        {
          timeoutMs: 100,
          cancelOnDisconnect,
        },
      );
      expect(result.timedOut).toBe(true);
      expect(signal).toBeDefined();
      await Bun.sleep(20);
      setup.resolve();
      await completed.promise;
      expect(signal?.aborted).toBe(cancelOnDisconnect);
      expect(actions).toBe(cancelOnDisconnect ? 0 : 1);
    } finally {
      setup.resolve();
      server.stop();
    }
  });
}

describe("client listing through IPC", () => {
  const savedAuth = process.env.DISABLE_HTTP_AUTH;
  const clientListSchema = z.looseObject({
    clients: z.array(z.looseObject({ clientId: z.string() })),
  });

  let fakeLocalPrincipalId: string | undefined = "guardian-local";

  const routeFor = (operationId: string) => {
    const route = ROUTES.find((r) => r.operationId === operationId);
    if (!route) {
      throw new Error(`no route: ${operationId}`);
    }
    return route;
  };

  // ── Fixtures ─────────────────────────────

  function registerClient(args: {
    clientId: string;
    actorPrincipalId?: string;
  }): void {
    assistantEventHub.subscribe({
      type: "client",
      clientId: args.clientId,
      interfaceId: "macos",
      capabilities: ["host_bash", "host_file", "host_cu"],
      actorPrincipalId: args.actorPrincipalId,
      callback: () => {},
    });
  }

  function clearHub(): void {
    const ids = assistantEventHub.listClients().map((c) => c.clientId);
    for (const id of ids) {
      assistantEventHub.disposeClient(id);
    }
  }

  /**
   * Compose the IPC adapter with the route as the daemon dispatch does.
   */
  async function listClients(headers: Record<string, string> = {}) {
    const args = injectLocalActorHeader({ headers });
    const result = await routeFor("list_clients").handler({
      ...args,
      queryParams: {},
    });
    return clientListSchema.parse(result);
  }

  beforeEach(() => {
    spyOn(identity, "findLocalGuardianPrincipalId").mockImplementation(
      async () => fakeLocalPrincipalId,
    );
    delete process.env.DISABLE_HTTP_AUTH;
    fakeLocalPrincipalId = "guardian-local";
    clearHub();
  });

  afterEach(() => {
    mock.restore();
    clearHub();
    if (savedAuth === undefined) {
      delete process.env.DISABLE_HTTP_AUTH;
    } else {
      process.env.DISABLE_HTTP_AUTH = savedAuth;
    }
  });

  describe("assistant clients list over IPC — same-user filter", () => {
    test("returns same-user clients in non-dev-bypass mode", async () => {
      registerClient({
        clientId: "client-self-1",
        actorPrincipalId: "guardian-local",
      });
      registerClient({
        clientId: "client-self-2",
        actorPrincipalId: "guardian-local",
      });
      registerClient({
        clientId: "client-other",
        actorPrincipalId: "other-user",
      });

      const parsed = clientListSchema.parse(await listClients());
      const ids = parsed.clients.map((c) => c.clientId).sort();
      expect(ids).toEqual(["client-self-1", "client-self-2"]);
    });

    test("returns empty when no local guardian principal is bound (fail-closed)", async () => {
      fakeLocalPrincipalId = undefined;
      registerClient({
        clientId: "client-self",
        actorPrincipalId: "guardian-local",
      });

      const parsed = clientListSchema.parse(await listClients());
      expect(parsed.clients).toEqual([]);
    });

    test("auth-disabled mode still scopes direct IPC to the local guardian", async () => {
      process.env.DISABLE_HTTP_AUTH = "true";
      registerClient({
        clientId: "client-self",
        actorPrincipalId: "guardian-local",
      });
      registerClient({
        clientId: "client-other",
        actorPrincipalId: "other-user",
      });

      const parsed = clientListSchema.parse(await listClients());
      const ids = parsed.clients.map((c) => c.clientId).sort();
      expect(ids).toEqual(["client-self"]);
    });

    test("gateway-proxied requests use their actor and fail closed without one", async () => {
      registerClient({ clientId: "local", actorPrincipalId: "guardian-local" });
      registerClient({ clientId: "remote", actorPrincipalId: "remote-actor" });
      const headers = { "x-cadet-proxy-server": "ipc" };
      expect((await listClients(headers)).clients).toEqual([]);
      expect(
        (
          await listClients({
            ...headers,
            "x-cadet-actor-principal-id": "remote-actor",
          })
        ).clients.map((client) => client.clientId),
      ).toEqual(["remote"]);
    });
  });
});
