import assert from "node:assert/strict";
/**
 * The `notices/` sub-namespace of a plugin's routes belongs to the gateway.
 *
 * The gateway posts its admission-denied notice there and the plugin acts on
 * it with its own vendor credentials, without running a turn. An actor client
 * reaching the same path could hand the plugin a forged notice, so the runtime
 * serves the prefix to the gateway's service principal only, ahead of the
 * `x/:path*` catch-all that every other plugin route is served through. These
 * tests drive the real router with real auth contexts so the ordering, not
 * just the declared policy, is what is proved.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import { PLUGIN_ADMISSION_DENIED_NOTICE_PATH } from "@mycadet/gateway-client";
import { z } from "zod";

// Route policies are only evaluated when HTTP auth is on.
import { getWorkspacePluginsDir } from "../../util/layout.js";
import { getWorkspaceRoutesDir } from "../../util/layout.js";
import { resolveScopeProfile } from "../auth/scopes.js";
import type { AuthContext, ScopeProfile } from "../auth/types.js";
import { HttpRouter } from "../http-router.js";
import { RouteResponse } from "./types.js";
import { RouteHandlerArgs } from "./types.js";
import { ROUTES } from "./user-routes.js";
import { serveUserRoute } from "./user-routes.js";

const PLUGIN = "echo-plugin";
const NOTICE_ENDPOINT = `x/plugins/${PLUGIN}/${PLUGIN_ADMISSION_DENIED_NOTICE_PATH}`;
const NOTICE_ROOT_ENDPOINT = `x/plugins/${PLUGIN}/notices`;
const SIBLING_ENDPOINT = `x/plugins/${PLUGIN}/status`;
const METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
] as const;

const ECHO_HANDLER = `
function echo(request) {
  return Response.json({
    pathname: new URL(request.url).pathname,
    principalType: request.headers.get("x-cadet-principal-type"),
  });
}
export const GET = echo;
export const POST = echo;
export const PUT = echo;
export const PATCH = echo;
export const DELETE = echo;
`;

function context(
  principalType: AuthContext["principalType"],
  scopeProfile: ScopeProfile,
): AuthContext {
  return {
    subject: `${principalType}:self:test`,
    principalType,
    assistantId: "self",
    actorPrincipalId: principalType === "actor" ? "user-123" : undefined,
    scopeProfile,
    scopes: resolveScopeProfile(scopeProfile),
    policyEpoch: 0,
  };
}

const ACTOR = context("actor", "actor_client_v1");
const GATEWAY = context("svc_gateway", "gateway_service_v1");
const LOCAL = context("local", "local_v1");

let server: ReturnType<typeof Bun.serve>;
let router: HttpRouter;

beforeAll(() => {
  // The router's dispatch signature carries the Bun server for WebSocket
  // upgrades; user routes never touch it.
  server = Bun.serve({ port: 0, fetch: () => new Response("unused") });
  router = new HttpRouter();
});

afterAll(() => {
  server.stop(true);
});

beforeEach(() => {
  const routesDir = join(getWorkspacePluginsDir(), PLUGIN, "routes");
  mkdirSync(join(routesDir, "notices"), { recursive: true });
  writeFileSync(
    join(routesDir, "notices", "admission-denied.ts"),
    ECHO_HANDLER,
  );
  writeFileSync(join(routesDir, "notices", "index.ts"), ECHO_HANDLER);
  writeFileSync(join(routesDir, "status.ts"), ECHO_HANDLER);
});

afterEach(() => {
  rmSync(getWorkspacePluginsDir(), { recursive: true, force: true });
});

async function dispatch(
  method: string,
  endpoint: string,
  authContext: AuthContext,
): Promise<Response> {
  const url = new URL(`http://127.0.0.1/v1/${endpoint}`);
  const req = new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: method === "GET" || method === "HEAD" ? undefined : "{}",
  });
  const response = await router.dispatch(
    endpoint,
    req,
    url,
    server,
    authContext,
  );
  if (!response) {
    throw new Error(`no route matched ${method} ${endpoint}`);
  }
  return response;
}

describe("plugin notice routes", () => {
  test("an actor client cannot post a notice", async () => {
    const response = await dispatch("POST", NOTICE_ENDPOINT, ACTOR);
    expect(response.status).toBe(403);
  });

  test("a local caller cannot post a notice either", async () => {
    const response = await dispatch("POST", NOTICE_ENDPOINT, LOCAL);
    expect(response.status).toBe(403);
  });

  test("the reservation covers every method under the prefix", async () => {
    for (const method of METHODS) {
      const response = await dispatch(method, NOTICE_ENDPOINT, ACTOR);
      expect(response.status).toBe(403);
    }
  });

  test("the namespace root is reserved too", async () => {
    // `routes/notices/index.ts` is a handler at `notices`, which no catch-all
    // param can match, so it has its own definition. The trailing-slash
    // spelling normalizes to the same endpoint.
    expect((await dispatch("POST", NOTICE_ROOT_ENDPOINT, ACTOR)).status).toBe(
      403,
    );
    expect(
      (await dispatch("POST", `${NOTICE_ROOT_ENDPOINT}/`, ACTOR)).status,
    ).toBe(403);
    const response = await dispatch("POST", NOTICE_ROOT_ENDPOINT, GATEWAY);
    expect(response.status).toBe(200);
    const body = z
      .looseObject({
        pathname: z.string(),
        principalType: z.union([z.null(), z.string()]),
      })
      .parse(await response.json());
    expect(body.principalType).toBe("svc_gateway");
  });

  test("a respelled path does not reach the handler through the catch-all", async () => {
    // The notice definitions match literal segments on the wire spelling;
    // the catch-all decodes and the filesystem folds, so each of these would
    // otherwise resolve to `notices/admission-denied.ts` under the actor
    // policy.
    const respellings = [
      `x/plugins/${PLUGIN}/%6eotices/admission-denied`,
      `x/%70lugins/${PLUGIN}/notices/admission-denied`,
      `x/plugins/${PLUGIN}//notices/admission-denied`,
      `x/plugins/${PLUGIN}/./notices/admission-denied`,
      `x/plugins/${PLUGIN}/Notices/admission-denied`,
      `x/plugins/${PLUGIN}/%6eotices`,
    ];
    for (const endpoint of respellings) {
      const response = await dispatch("POST", endpoint, ACTOR);
      expect(response.status).toBe(403);
    }
  });

  test("a respelling of an ordinary plugin route still serves", async () => {
    // The refusal is about the namespace, not about encoding in general.
    const response = await dispatch(
      "POST",
      `x/plugins/${PLUGIN}/%73tatus`,
      ACTOR,
    );
    expect(response.status).toBe(200);
  });

  test("the gateway's service principal reaches the plugin's handler", async () => {
    const response = await dispatch("POST", NOTICE_ENDPOINT, GATEWAY);
    expect(response.status).toBe(200);
    const body = z
      .looseObject({
        pathname: z.string(),
        principalType: z.union([z.null(), z.string()]),
      })
      .parse(await response.json());
    expect(body.principalType).toBe("svc_gateway");
    expect(body.pathname).toBe(`/v1/${NOTICE_ENDPOINT}`);
  });

  test("the rest of the plugin's namespace still serves actor clients", async () => {
    const response = await dispatch("POST", SIBLING_ENDPOINT, ACTOR);
    expect(response.status).toBe(200);
    const body = z
      .looseObject({
        pathname: z.string(),
        principalType: z.union([z.null(), z.string()]),
      })
      .parse(await response.json());
    expect(body.principalType).toBe("actor");
    expect(body.pathname).toBe(`/v1/${SIBLING_ENDPOINT}`);
  });

  test("served over IPC, the handler sees the full plugin path", async () => {
    // No wire URL on that transport: the route rebuilds it from the params
    // it matched, and the plugin segment has to survive the rebuild.
    const route = ROUTES.find(
      (r) => r.operationId === "plugin_notice_route_post",
    )!;
    const response = await route.handler({
      pathParams: {
        plugin: PLUGIN,
        path: PLUGIN_ADMISSION_DENIED_NOTICE_PATH.slice("notices/".length),
      },
      headers: { "x-cadet-principal-type": "svc_gateway" },
      body: {},
    });
    assert(response instanceof RouteResponse);
    expect(response.status).toBe(200);
    const body = z
      .looseObject({
        pathname: z.string(),
        principalType: z.union([z.null(), z.string()]),
      })
      .parse(await new Response(response.body).json());
    expect(body.pathname).toBe(`/${NOTICE_ENDPOINT}`);
    expect(body.principalType).toBe("svc_gateway");
  });
});

const ROUTE_PATH = "hello world";

const ECHO_HANDLER_SRC = `export function GET(request) {
  const url = new URL(request.url);
  return Response.json({
    origin: url.origin,
    pathname: url.pathname,
    tags: url.searchParams.getAll("tag"),
    subject: request.headers.get("x-cadet-subject"),
    principalType: request.headers.get("x-cadet-principal-type"),
    actorPrincipalId: request.headers.get("x-cadet-actor-principal-id"),
    clientId: request.headers.get("x-cadet-client-id"),
  });
}
`;

interface EchoBody {
  origin: string;
  pathname: string;
  tags: string[];
  subject: string | null;
  principalType: string | null;
  actorPrincipalId: string | null;
  clientId: string | null;
}

async function getHandler(args: RouteHandlerArgs): Promise<RouteResponse> {
  const route = ROUTES.find((route) => route.operationId === "user_route_get");
  if (!route) {
    throw new Error("Expected the user route GET handler");
  }
  const result = await route.handler(args);
  if (!(result instanceof RouteResponse)) {
    throw new Error("Expected a RouteResponse");
  }
  return result;
}

const IDENTITY_HEADERS_IN: Record<string, string> = {
  "x-cadet-principal-type": "actor",
  "x-cadet-actor-principal-id": "user-123",
  "x-cadet-subject": "actor:self:user-123",
  "x-cadet-client-id": "client-abc",
};

async function echoRouteHandler(args: RouteHandlerArgs): Promise<EchoBody> {
  return readEchoBody(await getHandler(args));
}

async function readEchoBody(response: RouteResponse): Promise<EchoBody> {
  expect(response.status).toBe(200);
  return z
    .looseObject({
      origin: z.string(),
      pathname: z.string(),
      tags: z.array(z.string()),
      subject: z.union([z.null(), z.string()]),
      principalType: z.union([z.null(), z.string()]),
      actorPrincipalId: z.union([z.null(), z.string()]),
      clientId: z.union([z.null(), z.string()]),
    })
    .parse(await new Response(response.body).json());
}

beforeEach(() => {
  mkdirSync(getWorkspaceRoutesDir(), { recursive: true });
  writeFileSync(
    join(getWorkspaceRoutesDir(), `${ROUTE_PATH}.ts`),
    ECHO_HANDLER_SRC,
  );
});

afterEach(() => {
  rmSync(getWorkspaceRoutesDir(), { recursive: true, force: true });
});

describe("user route request URL", () => {
  test("served over HTTP, the wire path and query reach the handler intact", async () => {
    const body = await echoRouteHandler({
      pathParams: { path: ROUTE_PATH },
      // The flattened record the adapter also passes: last value wins, so it
      // cannot be the source of the repeated keys.
      queryParams: { tag: "b" },
      rawUrl: new URL("http://127.0.0.1:4747/v1/x/hello%20world?tag=a&tag=b"),
      headers: IDENTITY_HEADERS_IN,
    });

    expect(body.pathname).toBe("/v1/x/hello%20world");
    expect(body.tags).toEqual(["a", "b"]);
  });

  test("served over IPC, the URL is rebuilt from the matched path and query", async () => {
    const body = await echoRouteHandler({
      pathParams: { path: ROUTE_PATH },
      queryParams: { tag: "b" },
      headers: IDENTITY_HEADERS_IN,
    });

    expect(body.pathname).toBe("/x/hello%20world");
    expect(body.tags).toEqual(["b"]);
  });

  test("a forged rawUrl falls back to the rebuilt URL", async () => {
    // An IPC caller controls every handler arg, and
    // `new URL("//host/x", "http://localhost")` resolves to `http://host/x`,
    // so a plain object claiming a two-slash pathname would defeat the origin
    // this code exists to pin. Only a real URL is trusted.
    const response = await serveUserRoute(
      "GET",
      {
        queryParams: { tag: "b" },
        rawUrl: {
          pathname: "//evil.example.com/v1/x/hello%20world",
          search: "?tag=a",
        },
        headers: IDENTITY_HEADERS_IN,
      },
      ROUTE_PATH,
    );
    const body = await readEchoBody(response);

    expect(body.origin).toBe("http://localhost");
    expect(body.pathname).toBe("/x/hello%20world");
    expect(body.tags).toEqual(["b"]);
  });

  test("the origin is the same synthetic host on both transports", async () => {
    const overHttp = await echoRouteHandler({
      pathParams: { path: ROUTE_PATH },
      rawUrl: new URL("http://127.0.0.1:4747/v1/x/hello%20world?tag=a&tag=b"),
      headers: IDENTITY_HEADERS_IN,
    });
    const overIpc = await echoRouteHandler({
      pathParams: { path: ROUTE_PATH },
      headers: IDENTITY_HEADERS_IN,
    });

    expect(overHttp.origin).toBe("http://localhost");
    expect(overIpc.origin).toBe("http://localhost");
  });
});

describe("user route identity headers", () => {
  test("the verified subject does not reach a user-authored handler", async () => {
    const body = await echoRouteHandler({
      pathParams: { path: ROUTE_PATH },
      rawUrl: new URL("http://127.0.0.1:4747/v1/x/hello%20world"),
      headers: IDENTITY_HEADERS_IN,
    });

    expect(body.subject).toBeNull();
  });

  test("the caller's principal type, actor id, and other headers still do", async () => {
    const body = await echoRouteHandler({
      pathParams: { path: ROUTE_PATH },
      headers: IDENTITY_HEADERS_IN,
    });

    expect(body.principalType).toBe("actor");
    expect(body.actorPrincipalId).toBe("user-123");
    expect(body.clientId).toBe("client-abc");
  });
});
