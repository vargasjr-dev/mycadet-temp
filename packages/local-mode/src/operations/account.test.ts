/**
 * The account-level operator row: the versioned spellings match the
 * route table, the waitlist spelling is gone (it folds into the
 * subscription read's reason), and a dial without a cloud token reads
 * as the 401 the bundle turns into a hidden profile section.
 */
import { describe, expect, test } from "bun:test";

import type { OperatorRequest } from "./routes";
import { OPERATOR_ROUTES } from "./routes.js";
import { runAccountSubscriptionRoute } from "./account.js";

function rowFor(method: string, path: string) {
  return OPERATOR_ROUTES.find(
    (route) => route.method === method && route.pattern.test(path),
  );
}

describe("the account subscription row", () => {
  test("both versioned spellings match the route table", () => {
    expect(rowFor("GET", "/v1/account/subscription")).toBeDefined();
    expect(rowFor("GET", "/api/account/subscription")).toBeDefined();
    expect(rowFor("GET", "/account/subscription")).toBeUndefined();
    expect(rowFor("GET", "/v1/account/waitlist")).toBeUndefined();
    expect(rowFor("GET", "/v1/account/unknown")).toBeUndefined();
  });

  test("a dial without a cloud token is a 401", async () => {
    const request: OperatorRequest = {
      assistant: null,
      method: "GET",
      path: "/v1/account/subscription",
      headers: new Headers(),
      body: null,
      signal: null,
    };
    const subscription = await runAccountSubscriptionRoute(request);
    expect(subscription.status).toBe(401);
  });
});
