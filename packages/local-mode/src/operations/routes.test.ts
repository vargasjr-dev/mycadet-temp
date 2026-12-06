import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { IncomingHttpHeaders } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { forwardOperatorRequest } from "./routes";
import { MemoryCookieJar } from "../__tests__/helpers/memory-cookie-jar";

// The proxy row forwards through globalThis.fetch; the real one stays
// snapshotted for the per-test restore (bun runs every test file in one
// process with a shared loader).
const realFetch = globalThis.fetch;

let tmpDir = "";
let lockfilePath = "";

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cadet-proxy-op-"));
  lockfilePath = path.join(tmpDir, "cadet", "lockfile.json");
  process.env.XDG_CONFIG_HOME = tmpDir;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.XDG_CONFIG_HOME;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const seedLocalEntry = () => {
  fs.mkdirSync(path.dirname(lockfilePath), { recursive: true });
  fs.writeFileSync(
    lockfilePath,
    JSON.stringify({
      assistants: [
        {
          assistantId: "asst-local",
          cloud: "local",
          port: 7830,
          instanceDir: tmpDir,
        },
      ],
      activeAssistant: null,
    }),
  );
};

type GatewayCall = {
  url: string;
  method: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
};

const stubGatewayFetch = (
  respond: (call: GatewayCall) => Response | Promise<Response> = () =>
    new Response("gateway says hi"),
): GatewayCall[] => {
  const calls: GatewayCall[] = [];
  globalThis.fetch = mock(async (input: unknown, init?: unknown) => {
    const request =
      input instanceof Request
        ? input
        : new Request(input as string, init as RequestInit | undefined);
    const call: GatewayCall = {
      url: request.url,
      method: request.method,
      headers: request.headers,
      body: request.body as ReadableStream<Uint8Array> | null,
    };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return calls;
};

/** Dispatches the scoped proxy surface through the real dispatcher. */
const runProxy = async (
  tail: string,
  init?: {
    method?: string;
    headers?: Headers;
    body?: ReadableStream | null;
    peer?: string | null;
    cookieJar?: MemoryCookieJar;
  },
): Promise<Response> => {
  const path = `/v1/assistants/asst-local/${tail}`;
  const request = new Request(`http://operator.test${path}`, {
    method: init?.method ?? "GET",
    headers: init?.headers,
    body: init?.body ?? null,
  });
  const response = await forwardOperatorRequest(request, {
    peer: init?.peer ?? null,
    ...(init?.cookieJar ? { cookieJar: init.cookieJar } : {}),
  });
  expect(response).not.toBeNull();
  return response!;
};

describe("the operator route table — the proxy catch-all", () => {
  test("the scoped tail proxies verbatim, stamping the rightmost X-Forwarded-For entry", async () => {
    seedLocalEntry();
    const calls = stubGatewayFetch();
    await runProxy("things", {
      headers: new Headers({ "x-forwarded-for": "203.0.113.9, 198.51.100.7" }),
    });
    expect(new URL(calls[0]!.url).pathname).toBe(
      "/v1/assistants/asst-local/things",
    );
    expect(calls[0]!.headers.get("x-cadet-client-ip")).toBe("198.51.100.7");
  });

  test("the dial carries the host's jar cookies when the caller brings none", async () => {
    seedLocalEntry();
    const calls = stubGatewayFetch();
    const jar = new MemoryCookieJar();
    await jar.set("http://127.0.0.1:7830", {
      name: "cadet_web_access",
      value: "edge-token-1",
    });
    await jar.set("http://127.0.0.1:7830", {
      name: "cadet_web_refresh",
      value: "edge-token-2",
    });
    await runProxy("conversations", { cookieJar: jar });
    expect(calls[0]!.headers.get("cookie")).toBe(
      "cadet_web_access=edge-token-1; cadet_web_refresh=edge-token-2",
    );
  });

  test("a caller's own cookie wins — the jar never double-attaches", async () => {
    seedLocalEntry();
    const calls = stubGatewayFetch();
    const jar = new MemoryCookieJar();
    await jar.set("http://127.0.0.1:7830", {
      name: "cadet_web_access",
      value: "jar-copy",
    });
    await runProxy("conversations", {
      headers: new Headers({ cookie: "cadet_web_access=browser-pair" }),
      cookieJar: jar,
    });
    expect(calls[0]!.headers.get("cookie")).toBe(
      "cadet_web_access=browser-pair",
    );
  });

  test("a rotation response re-stores the fresh pair for the gateway origin", async () => {
    seedLocalEntry();
    const jar = new MemoryCookieJar();
    stubGatewayFetch(() => {
      const headers = new Headers();
      headers.append(
        "set-cookie",
        "cadet_web_access=rotated-1; HttpOnly; Path=/; SameSite=Strict",
      );
      return new Response("ok", { headers });
    });
    const response = await runProxy("conversations", { cookieJar: jar });
    // The dispatcher parsed the Set-Cookie value into the store's grain
    // and stored it for the origin the next dial attaches.
    expect(jar.store.get("http://127.0.0.1:7830")).toEqual([
      {
        name: "cadet_web_access",
        value: "rotated-1",
        path: "/",
        httpOnly: true,
        sameSite: "strict",
      },
    ]);
    // The Set-Cookie headers still ride for native browser jars.
    expect(response.headers.getSetCookie()).toHaveLength(1);
  });

  test("a host without a jar forwards the rotation untouched — its browser jars natively", async () => {
    seedLocalEntry();
    stubGatewayFetch(() => {
      const headers = new Headers();
      headers.append(
        "set-cookie",
        "cadet_web_access=rotated-1; HttpOnly; Path=/; SameSite=Strict",
      );
      return new Response("ok", { headers });
    });
    const response = await runProxy("conversations");
    expect(response.headers.getSetCookie()).toHaveLength(1);
  });

  test("the client-ip stamp falls back to the raw peer, then the loopback default", async () => {
    seedLocalEntry();
    const calls = stubGatewayFetch();
    await runProxy("things", { peer: "198.51.100.7" });
    expect(calls[0]!.headers.get("x-cadet-client-ip")).toBe("198.51.100.7");
    await runProxy("things");
    expect(calls[1]!.headers.get("x-cadet-client-ip")).toBe("127.0.0.1");
  });

  test("the mount's Headers normalize: lists comma-join, undefined drops", async () => {
    seedLocalEntry();
    const calls = stubGatewayFetch();
    const caller = new Headers();
    caller.append("x-forwarded-for", "203.0.113.9");
    caller.append("x-forwarded-for", "198.51.100.7");
    caller.set("authorization", "Bearer device-token");
    await runProxy("things", { headers: caller });
    const headers = calls[0]!.headers;
    expect(headers.get("x-cadet-client-ip")).toBe("198.51.100.7");
    expect(headers.get("authorization")).toBe("Bearer device-token");
  });

  test("strips the host and hop-by-hop headers from the upstream request", async () => {
    seedLocalEntry();
    const calls = stubGatewayFetch();
    await runProxy("things", {
      headers: new Headers({
        host: "camping.ngrok-free.dev",
        connection: "keep-alive",
        "keep-alive": "timeout=5",
        authorization: "Bearer device-token",
      }),
    });
    const headers = calls[0]!.headers;
    expect(headers.get("host")).toBeNull();
    expect(headers.get("connection")).toBeNull();
    expect(headers.get("keep-alive")).toBeNull();
    // The caller's own headers ride as-is.
    expect(headers.get("authorization")).toBe("Bearer device-token");
  });

  test("drops the length and encoding headers a decoded proxied response outgrows", async () => {
    seedLocalEntry();
    stubGatewayFetch(
      () =>
        new Response("gateway body", {
          status: 201,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": "999",
            "Content-Encoding": "gzip",
          },
        }),
    );
    const response = await runProxy("things");
    expect(response.status).toBe(201);
    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.text()).toBe("gateway body");
  });

  test("streams a POST body to the gateway (duplex half)", async () => {
    seedLocalEntry();
    const calls = stubGatewayFetch(() => new Response(null, { status: 204 }));
    const response = await runProxy("messages", {
      method: "POST",
      body: new Response("the message body").body,
      headers: new Headers({ "content-type": "text/plain" }),
    });
    expect(response.status).toBe(204);
    expect(calls[0]!.method).toBe("POST");
    expect(await new Response(calls[0]!.body).text()).toBe("the message body");
  });

  test("redirects pass through un-followed (the caller owns its own 3xx)", async () => {
    seedLocalEntry();
    stubGatewayFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://gw.example.com/next" },
        }),
    );
    const response = await runProxy("things");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://gw.example.com/next",
    );
  });

  test("a proxied response is never re-compressed", async () => {
    seedLocalEntry();
    stubGatewayFetch(
      () =>
        new Response("<html>gateway html</html>", {
          headers: { "content-type": "text/html" },
        }),
    );
    const response = await runProxy("page", {
      headers: new Headers({ "accept-encoding": "gzip" }),
    });
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(await response.text()).toBe("<html>gateway html</html>");
  });

  test("an unknown id answers 404 — the dispatcher does not pass it down", async () => {
    seedLocalEntry();
    const calls = stubGatewayFetch();
    const response = await forwardOperatorRequest(
      new Request("http://operator.test/v1/assistants/asst-ghost/things"),
    );
    expect(response?.status).toBe(404);
    expect(calls).toHaveLength(0);
  });
});

describe("the proxy catch-all — the ASSISTANT_PROXY_TRANSPORT=ipc toggle", () => {
  const savedTransport = process.env.ASSISTANT_PROXY_TRANSPORT;

  afterEach(() => {
    if (savedTransport === undefined) {
      delete process.env.ASSISTANT_PROXY_TRANSPORT;
    } else {
      process.env.ASSISTANT_PROXY_TRANSPORT = savedTransport;
    }
  });

  test("the toggle stamps x-cadet-proxy-server: ipc on the forward", async () => {
    seedLocalEntry();
    process.env.ASSISTANT_PROXY_TRANSPORT = "ipc";
    const calls = stubGatewayFetch();
    await runProxy("things");
    expect(calls[0]!.headers.get("x-cadet-proxy-server")).toBe("ipc");
  });

  test("unset (or http) forwards without the header", async () => {
    seedLocalEntry();
    delete process.env.ASSISTANT_PROXY_TRANSPORT;
    const calls = stubGatewayFetch();
    await runProxy("things");
    expect(calls[0]!.headers.get("x-cadet-proxy-server")).toBeNull();

    process.env.ASSISTANT_PROXY_TRANSPORT = "http";
    await runProxy("things");
    expect(calls[1]!.headers.get("x-cadet-proxy-server")).toBeNull();
  });

  test("the toggle overrides whatever the client supplied", async () => {
    seedLocalEntry();
    process.env.ASSISTANT_PROXY_TRANSPORT = "ipc";
    const calls = stubGatewayFetch();
    await runProxy("things", {
      headers: new Headers({ "x-cadet-proxy-server": "http" }),
    });
    expect(calls[0]!.headers.get("x-cadet-proxy-server")).toBe("ipc");
  });
});

// merged from packages/local-mode/src/operations-migrations.test.ts
// Self-contained by design: no module-level mocks. The suite's other files
// mock shared modules (cloud-auth, loopback-fetch, the lookup) through bun's
// process-wide registry, and that registry is order-sensitive enough that
// one more mock.module-ing file here broke unrelated wake/sleep suites in
// CI. Everything this row needs is drivable through the real modules: a
// seeded lockfile resolves the entry, the env token authenticates the
// operator, the env cloud URL points the hop, and the HTTP boundary is the
// one thing faked — the global fetch, restored after every test.
const { forwardOperatorRequest } = await import("./routes");

const operations_migrations__ENTRY = {
  assistantId: "test-assistant",
  cloud: "local",
  cloudOrganizationId: "org-123",
};

const operations_migrations__CLOUD_URL = "https://test-cloud.mycadet.ai";

let operations_migrations__tmpDir: string;
let operations_migrations__realFetch: typeof fetch;
let operations_migrations__realXdg: string | undefined;
let operations_migrations__fetchCalls: Array<{
  url: string;
  init: RequestInit;
}> = [];

beforeEach(() => {
  operations_migrations__tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "cadet-migrations-op-"),
  );
  operations_migrations__realXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = operations_migrations__tmpDir;
  fs.mkdirSync(path.join(operations_migrations__tmpDir, "cadet"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(operations_migrations__tmpDir, "cadet", "lockfile.json"),
    JSON.stringify({
      assistants: [operations_migrations__ENTRY],
      activeAssistant: operations_migrations__ENTRY.assistantId,
    }),
  );
  process.env.CADET_CLOUD_TOKEN = "operator-token";
  process.env.CADET_CLOUD_URL = operations_migrations__CLOUD_URL;

  operations_migrations__realFetch = globalThis.fetch;
  operations_migrations__fetchCalls = [];
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    operations_migrations__fetchCalls.push({
      url: String(input),
      init: (init ?? {}) as RequestInit,
    });
    return new Response(
      JSON.stringify({
        url: "https://storage.example/download",
        bundle_key: "bundle-1",
        expires_at: "2026-11-10T18:00:00Z",
      }),
      { status: 201 },
    );
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = operations_migrations__realFetch;
  delete process.env.CADET_CLOUD_TOKEN;
  delete process.env.CADET_CLOUD_URL;
  if (operations_migrations__realXdg === undefined)
    delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = operations_migrations__realXdg;
  fs.rmSync(operations_migrations__tmpDir, { recursive: true, force: true });
});

afterAll(() => {
  globalThis.fetch = operations_migrations__realFetch;
});

async function dial(
  method: string,
  path: string,
  init?: { headers?: Record<string, string>; body?: string },
): Promise<Response | null> {
  return forwardOperatorRequest(
    new Request(`http://operator.test${path}`, {
      method,
      headers: init?.headers,
      body: init?.body ? new Blob([init.body]).stream() : undefined,
      ...(init?.body ? { duplex: "half" as const } : {}),
    }),
  );
}

describe("the migrations operator row", () => {
  test("the signed-url dial hops to the cloud on the operator's credentials", async () => {
    const res = await dial(
      "POST",
      `/v1/assistants/${operations_migrations__ENTRY.assistantId}/migrations/signed-url/`,
      {
        body: JSON.stringify({
          operation: "download",
          bundle_key: "bundle-1",
        }),
      },
    );
    expect(res?.status).toBe(201);
    await res?.json();

    expect(operations_migrations__fetchCalls.length).toBe(1);
    // The cloud's dial is not assistant-addressed — the entry only
    // contributes the organization header.
    expect(operations_migrations__fetchCalls[0].url).toBe(
      `${operations_migrations__CLOUD_URL}/v1/migrations/signed-url/`,
    );
    const headers = operations_migrations__fetchCalls[0].init.headers as Record<
      string,
      string
    >;
    expect(headers["X-Session-Token"]).toBe("operator-token");
    expect(headers["Cadet-Organization-Id"]).toBe("org-123");
    expect(operations_migrations__fetchCalls[0].init.body).toBe(
      JSON.stringify({ operation: "download", bundle_key: "bundle-1" }),
    );
    // The non-streaming rows ride the fixed upstream timeout.
    expect(operations_migrations__fetchCalls[0].init.signal).toBeInstanceOf(
      AbortSignal,
    );
  });

  test("an operator with no cloud token answers 401", async () => {
    delete process.env.CADET_CLOUD_TOKEN;

    const res = await dial(
      "POST",
      `/v1/assistants/${operations_migrations__ENTRY.assistantId}/migrations/signed-url/`,
      { body: "{}" },
    );
    expect(res?.status).toBe(401);
    expect(operations_migrations__fetchCalls.length).toBe(0);
  });

  test("an unknown assistant answers 404 from the dispatcher", async () => {
    fs.writeFileSync(
      path.join(operations_migrations__tmpDir, "cadet", "lockfile.json"),
      JSON.stringify({ assistants: [], activeAssistant: null }),
    );

    const res = await dial(
      "POST",
      "/v1/assistants/who-is-this/migrations/signed-url/",
      { body: "{}" },
    );
    expect(res?.status).toBe(404);
  });

  test("an unreachable cloud answers 502 with the body shape the web reads", async () => {
    globalThis.fetch = (async () => {
      throw new Error("boom");
    }) as unknown as typeof fetch;

    const res = await dial(
      "POST",
      `/v1/assistants/${operations_migrations__ENTRY.assistantId}/migrations/signed-url/`,
      { body: "{}" },
    );
    expect(res?.status).toBe(502);
    const body = (await res?.json()) as { detail?: string };
    expect(body.detail).toContain("Cadet Cloud");
  });
});
