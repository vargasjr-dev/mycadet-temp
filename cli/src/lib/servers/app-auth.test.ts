import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfigDir } from "@mycadet/local-mode";
import {
  appAuthSettings,
  createAppAuthorizer,
  resetAppCredentials,
} from "./app-auth.js";

const saved = { ...process.env };
const origin = "https://cadet.example";
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cadet-app-auth-test-"));
  process.env.XDG_CONFIG_HOME = root;
  delete process.env.CADET_APP_AUTH_PROVIDER;
  const config = resolveConfigDir();
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, "app-server-auth.json"),
    JSON.stringify({
      passwordHash: createHash("sha256").update("fixture").digest("hex"),
      sessionKey: "ab".repeat(32),
    }),
  );
});

afterEach(() => {
  for (const name of [
    "XDG_CONFIG_HOME",
    "CADET_APP_AUTH_PROVIDER",
    "CADET_APP_PUBLIC_URL",
    "CADET_APP_WORKOS_USER_ID",
    "WORKOS_CLIENT_ID",
    "WORKOS_API_KEY",
  ]) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(root, { recursive: true, force: true });
});

test("local auth challenges unauthenticated requests and strips Basic credentials on success", async () => {
  const authorize = createAppAuthorizer();
  const url = new URL("/v1/assistants/", origin);
  const unauthorized = await authorize(new Request(url));
  expect(unauthorized).toBeInstanceOf(Response);
  expect(unauthorized instanceof Response && unauthorized.status).toBe(401);

  const headers = {
    authorization: `Basic ${Buffer.from("cadet:fixture").toString("base64")}`,
  };
  const authenticated = await authorize(new Request(url, { headers }));
  expect(authenticated).toBeInstanceOf(Request);
  expect(authenticated.headers.has("authorization")).toBe(false);
  const forged = await authorize(
    new Request(url, {
      method: "POST",
      headers: { ...headers, origin: "https://other.example" },
    }),
  );
  expect(forged instanceof Response && forged.status).toBe(403);
});

test("an explicit local provider overrides the environment", () => {
  process.env.CADET_APP_AUTH_PROVIDER = "workos";
  expect(appAuthSettings("local").provider).toBe("local");
});

test("reset invalidates the old password in an already running authorizer", async () => {
  const authorize = createAppAuthorizer();
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    resetAppCredentials();
    const old = Buffer.from("cadet:fixture").toString("base64");
    const denied = await authorize(
      new Request(origin, {
        headers: { authorization: `Basic ${old}` },
      }),
    );
    expect(denied instanceof Response && denied.status).toBe(401);
    const password = String(log.mock.calls[0]?.[0]).match(
      /password ([A-Za-z0-9_-]+)/,
    )?.[1];
    if (!password) throw new Error("Missing generated password");
    const next = Buffer.from(`cadet:${password}`).toString("base64");
    const allowed = await authorize(
      new Request(origin, {
        headers: { authorization: `Basic ${next}` },
      }),
    );
    expect(allowed).toBeInstanceOf(Request);
  } finally {
    log.mockRestore();
  }
});

test("WorkOS requires matching state and the configured user before issuing a session", async () => {
  Object.assign(process.env, {
    CADET_APP_AUTH_PROVIDER: "workos",
    CADET_APP_PUBLIC_URL: origin,
    CADET_APP_WORKOS_USER_ID: "user_owner",
    WORKOS_CLIENT_ID: "client_fixture",
    WORKOS_API_KEY: "key_fixture",
  });
  const authorize = createAppAuthorizer();
  const start = await authorize(
    new Request(origin, { headers: { accept: "text/html" } }),
  );
  expect(start instanceof Response && start.status).toBe(303);
  const redirect = new URL(start.headers.get("location") ?? "");
  expect(redirect.origin).toBe("https://api.workos.com");
  const state = redirect.searchParams.get("state") ?? "";
  const cookie = start.headers.get("set-cookie")?.split(";")[0] ?? "";
  const callback = new URL("/_cadet/auth/callback", origin);
  callback.search = new URLSearchParams({
    state,
    code: "code_fixture",
  }).toString();
  const missingStateCookie = await authorize(new Request(callback));
  expect(
    missingStateCookie instanceof Response && missingStateCookie.status,
  ).toBe(403);
  const exchange = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ user: { id: "user_other" } }))
    .mockResolvedValueOnce(Response.json({ user: { id: "user_owner" } }));
  try {
    const wrongUser = await authorize(
      new Request(callback, { headers: { cookie } }),
    );
    expect(wrongUser instanceof Response && wrongUser.status).toBe(403);
    const owner = await authorize(
      new Request(callback, { headers: { cookie } }),
    );
    if (!(owner instanceof Response))
      throw new Error("Expected sign-in response");
    expect(owner.status).toBe(303);
    const session = owner.headers.getSetCookie()[1]?.split(";")[0] ?? "";
    const authenticated = await authorize(
      new Request(origin, { headers: { cookie: session } }),
    );
    expect(authenticated).toBeInstanceOf(Request);
    expect(authenticated.headers.has("cookie")).toBe(false);
  } finally {
    exchange.mockRestore();
  }
});
