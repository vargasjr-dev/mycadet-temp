/**
 * Tests for the `Request` the `/x/*` routes synthesize for user-authored
 * handler files.
 *
 * Three properties matter here. Fidelity: served over HTTP the handler sees the
 * pathname and query the client sent, so repeated query keys and
 * percent-encoded path segments survive; served over IPC there is no wire URL,
 * so both are rebuilt from the matched path and the flattened query. Stability:
 * the origin is synthetic on every transport, so a handler resolving a relative
 * URL against `request.url` reads the same host everywhere. And audience: the
 * verified
 * `x-cadet-subject` is daemon-side authorization material and stays out of
 * workspace code, while the identity the handler has always seen, and every
 * other header, still reaches it.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { z } from "zod";

import { getWorkspaceRoutesDir } from "../../../util/layout.js";
import { type RouteHandlerArgs, RouteResponse } from "../types.js";
import { ROUTES, serveUserRoute } from "../user-routes.js";

/** A path whose single segment is percent-encoded on the wire. */
const ROUTE_PATH = "hello world";

const ECHO_HANDLER = `export function GET(request) {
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

async function echo(args: RouteHandlerArgs): Promise<EchoBody> {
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
    ECHO_HANDLER,
  );
});

afterEach(() => {
  rmSync(getWorkspaceRoutesDir(), { recursive: true, force: true });
});

describe("user route request URL", () => {
  test("served over HTTP, the wire path and query reach the handler intact", async () => {
    const body = await echo({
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
    const body = await echo({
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
    const overHttp = await echo({
      pathParams: { path: ROUTE_PATH },
      rawUrl: new URL("http://127.0.0.1:4747/v1/x/hello%20world?tag=a&tag=b"),
      headers: IDENTITY_HEADERS_IN,
    });
    const overIpc = await echo({
      pathParams: { path: ROUTE_PATH },
      headers: IDENTITY_HEADERS_IN,
    });

    expect(overHttp.origin).toBe("http://localhost");
    expect(overIpc.origin).toBe("http://localhost");
  });
});

describe("user route identity headers", () => {
  test("the verified subject does not reach a user-authored handler", async () => {
    const body = await echo({
      pathParams: { path: ROUTE_PATH },
      rawUrl: new URL("http://127.0.0.1:4747/v1/x/hello%20world"),
      headers: IDENTITY_HEADERS_IN,
    });

    expect(body.subject).toBeNull();
  });

  test("the caller's principal type, actor id, and other headers still do", async () => {
    const body = await echo({
      pathParams: { path: ROUTE_PATH },
      headers: IDENTITY_HEADERS_IN,
    });

    expect(body.principalType).toBe("actor");
    expect(body.actorPrincipalId).toBe("user-123");
    expect(body.clientId).toBe("client-abc");
  });
});
