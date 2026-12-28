import { describe, expect, test } from "bun:test";

import { composeMiddleware, type HttpMiddleware } from "./compose.js";

describe("HTTP middleware", () => {
  const url = new URL("http://localhost/v1/test");
  const req = new Request(url);
  const server = { requestIP: () => null, upgrade: () => false };

  test("passes a transformed match downstream and unwinds responses in reverse order", async () => {
    const trace: string[] = [];
    const outer: HttpMiddleware = (next) => async (context) => {
      const { match } = context;
      trace.push("outer");
      const response = await next({
        ...context,
        match:
          match && "route" in match
            ? { ...match, captures: { id: "updated" } }
            : match,
      });
      trace.push("outer response");
      response?.headers.append("x-order", "outer");
      return response;
    };
    const inner: HttpMiddleware =
      (next) =>
      async (...args) => {
        trace.push("inner");
        const response = await next(...args);
        trace.push("inner response");
        response?.headers.append("x-order", "inner");
        return response;
      };
    const dispatch = composeMiddleware([outer, inner], async ({ match }) => {
      trace.push("handler");
      return new Response(match && "route" in match ? match.captures.id : null);
    });
    const response = await dispatch({
      req,
      url,
      server,
      match: {
        route: {
          endpoint: "test",
          method: "GET",
          operationId: "test",
          policy: null,
          handler: () => null,
        },
        captures: { id: "original" },
      },
    });
    expect(await response?.text()).toBe("updated");
    expect(response?.headers.get("x-order")).toBe("inner, outer");
    expect(trace).toEqual([
      "outer",
      "inner",
      "handler",
      "inner response",
      "outer response",
    ]);
  });

  test("allows middleware to return early without invoking downstream handlers", async () => {
    const deny: HttpMiddleware = () => async () =>
      new Response(null, { status: 403 });
    const dispatch = composeMiddleware([deny], async () => {
      throw new Error("unexpected dispatch");
    });
    expect((await dispatch({ match: null, req, url, server }))?.status).toBe(
      403,
    );
  });
});
