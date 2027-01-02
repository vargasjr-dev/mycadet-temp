import { afterEach, expect, spyOn, test } from "bun:test";
import {
  checkDecisionAuth,
  decisionToken,
  decide,
  elephant,
} from "./decision.js";

const actions = {
  GITHUB_ACTIONS: "true",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.org/token?foo=bar",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "github",
  BASETEN_WORKLOAD_IDENTITY_TRUST_RULE_ID: "rule",
};
const original = process.env;
afterEach(() => {
  process.env = original;
});

test("requires explicit credentials for semantic grading", async () => {
  expect(() => checkDecisionAuth({})).toThrow("BASETEN_API_KEY");
  expect(() =>
    checkDecisionAuth({ GITHUB_ACTIONS: "true", BASETEN_API_KEY: "ignored" }),
  ).toThrow("TRUST_RULE_ID");
  expect(await decisionToken({ BASETEN_API_KEY: "local" })).toBe("local");
});

test("exchanges GitHub OIDC for a bearer token and batches only the reply and questions", async () => {
  process.env = { ...original, ...actions };
  const http = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ value: "jwt" }))
    .mockResolvedValueOnce(Response.json({ access_token: "short-lived" }))
    .mockResolvedValueOnce(
      Response.json({ answers: { q0: { type: "noul", noul: 0.8 } } }),
    );
  try {
    expect(await decide("Hi", { q0: "Is this a greeting?" })).toEqual({
      q0: { type: "noul", noul: 0.8 },
    });
    const [[url, auth], [exchange, request], [endpoint, call]] =
      http.mock.calls;
    expect(new URL(String(url)).searchParams.get("audience")).toBe(
      "https://api.baseten.co",
    );
    expect(auth?.headers).toMatchObject({ Authorization: "Bearer github" });
    expect(exchange).toBe("https://api.baseten.co/v1/auth/token");
    expect(JSON.parse(String(request?.body))).toMatchObject({
      subject_token: "jwt",
      audience: "rule",
    });
    expect(endpoint).toBe("https://inference.baseten.co/v1/systemone");
    expect(call?.headers).toMatchObject({
      Authorization: "Bearer short-lived",
    });
    expect(JSON.parse(String(call?.body))).toEqual({
      model: elephant,
      state: { reply: "Hi" },
      questions: { q0: { type: "noul", instructions: "Is this a greeting?" } },
    });
  } finally {
    http.mockRestore();
  }
});

test("HTTP errors and invalid or missing probabilities cannot produce scores", async () => {
  process.env = {
    ...original,
    GITHUB_ACTIONS: "false",
    BASETEN_API_KEY: "test",
  };
  const http = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("private details", { status: 403 }))
    .mockResolvedValueOnce(
      Response.json({ answers: { q0: { type: "noul", noul: 1.1 } } }),
    )
    .mockResolvedValueOnce(Response.json({ answers: {} }));
  try {
    await expect(decide("Hi", { q0: "OK?" })).rejects.toThrow(
      /^Elephant failed \(HTTP 403\)$/,
    );
    await expect(decide("Hi", { q0: "OK?" })).rejects.toThrow();
    await expect(decide("Hi", { q0: "OK?" })).rejects.toThrow("omitted answer");
  } finally {
    http.mockRestore();
  }
});
