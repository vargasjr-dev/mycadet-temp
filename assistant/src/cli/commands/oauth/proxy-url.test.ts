import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { Command } from "commander";

import { useCliRequests } from "../../../__tests__/requests-mock.js";
import { applyCommandHelp } from "../../lib/cli-command-help.js";
import { oauthHelp } from "./index.help.js";
import { registerProxyUrlCommand } from "./proxy-url.js";

const ipc = useCliRequests();
// Capture the exit before the command catches the helper’s simulated exit and sets code 1.
const originalExit = process.exit;
let requestedExitCode: number | undefined;
beforeEach(() => {
  requestedExitCode = undefined;
  process.exit = (code?: number | string | null): never => {
    requestedExitCode = Number(code);
    throw new Error("process.exit");
  };
});
afterEach(() => {
  process.exit = originalExit;
  process.exitCode = 0;
});
let ipcResult: {
  ok: boolean;
  result?: unknown;
  error?: string;
  statusCode?: number;
} = { ok: true };

const GRANT = {
  ok: true,
  provider: "stripe_link",
  account: "user@example.com",
  baseUrl: "https://gateway.example.com/v1/oauth/proxy/stripe_link",
  path: "/v1/oauth/proxy/stripe_link",
  token: "grant-abc123",
  expiresAt: "2026-01-01T00:15:00.000Z",
  ttlSeconds: 900,
};

beforeEach(() => {
  ipc.on("oauth_proxy_grant", () => ipcResult);
  process.exitCode = 0;
  ipcResult = { ok: true, result: { ...GRANT } };
});

async function runProxyUrl(args: string[]): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number;
  error?: Error;
}> {
  const chunks: string[] = [];
  const errChunks: string[] = [];
  const originalWrite = process.stdout.write;
  const originalErrorWrite = process.stderr.write;
  const collect = (into: string[]) => (chunk: string | Uint8Array) => {
    into.push(
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(),
    );
    return true;
  };
  process.stdout.write = collect(chunks);
  process.stderr.write = collect(errChunks);

  let error: Error | undefined;
  try {
    const program = new Command();
    program.exitOverride();
    const oauth = program.command("oauth").description(oauthHelp.description);
    applyCommandHelp(oauth, oauthHelp);
    registerProxyUrlCommand(oauth);
    const proxyUrl = oauth.commands.find((c) => c.name() === "proxy-url");
    proxyUrl?.option("--json");
    await program.parseAsync(["node", "test", "oauth", "proxy-url", ...args]);
  } catch (err) {
    error = err instanceof Error ? err : new Error(String(err));
  } finally {
    process.stdout.write = originalWrite;
    process.stderr.write = originalErrorWrite;
  }

  return {
    stdout: chunks.join(""),
    stderr: errChunks.join(""),
    exitCode: requestedExitCode ?? Number(process.exitCode ?? 0),
    error,
  };
}

describe("assistant oauth proxy-url", () => {
  test("sends only the provider when no options are given", async () => {
    await runProxyUrl(["stripe_link"]);

    expect(ipc.calls()).toEqual([
      {
        method: "oauth_proxy_grant",
        params: { body: { provider: "stripe_link" } },
      },
    ]);
  });

  test("forwards --account and --ttl in the request body", async () => {
    await runProxyUrl([
      "stripe_link",
      "--account",
      "user@example.com",
      "--ttl",
      "120",
    ]);

    expect(ipc.calls()).toEqual([
      {
        method: "oauth_proxy_grant",
        params: {
          body: {
            provider: "stripe_link",
            account: "user@example.com",
            ttlSeconds: 120,
          },
        },
      },
    ]);
  });

  test("prints the grant as pretty JSON by default", async () => {
    const { stdout, exitCode } = await runProxyUrl(["stripe_link"]);

    expect(exitCode).toBe(0);
    expect(stdout).toBe(JSON.stringify(GRANT, null, 2) + "\n");
  });

  test("prints compact JSON with --json", async () => {
    const { stdout } = await runProxyUrl(["--json", "stripe_link"]);

    expect(stdout).toBe(JSON.stringify(GRANT) + "\n");
  });

  test("prints four export lines with --export, escaping single quotes", async () => {
    ipcResult = {
      ok: true,
      result: { ...GRANT, account: "o'brien@example.com" },
    };

    const { stdout } = await runProxyUrl(["stripe_link", "--export"]);

    expect(stdout.split("\n")).toEqual([
      `export CADET_OAUTH_PROXY_BASE_URL='${GRANT.baseUrl}'`,
      `export CADET_OAUTH_PROXY_TOKEN='${GRANT.token}'`,
      `export CADET_OAUTH_PROXY_EXPIRES_AT='${GRANT.expiresAt}'`,
      `export CADET_OAUTH_PROXY_ACCOUNT='o'\\''brien@example.com'`,
      "",
    ]);
  });

  test("omits the account export line when the grant carries no account", async () => {
    ipcResult = { ok: true, result: { ...GRANT, account: null } };

    const { stdout } = await runProxyUrl(["stripe_link", "--export"]);

    expect(stdout).not.toContain("CADET_OAUTH_PROXY_ACCOUNT");
    expect(stdout.trimEnd().split("\n")).toHaveLength(3);
  });

  test("--export ignores --json", async () => {
    const { stdout } = await runProxyUrl(["--json", "stripe_link", "--export"]);

    expect(stdout.startsWith("export CADET_OAUTH_PROXY_BASE_URL=")).toBe(true);
  });

  test("rejects a non-integer --ttl without calling IPC", async () => {
    const { exitCode } = await runProxyUrl(["stripe_link", "--ttl", "abc"]);

    expect(ipc.calls()).toEqual([]);
    expect(exitCode).toBe(2);
  });

  test.each([
    { flags: [] },
    { flags: ["--export"] },
    { flags: ["--export", "--json"] },
  ])("keeps a rejected grant off stdout with %p", async ({ flags }) => {
    ipcResult = {
      ok: false,
      error: "Unknown provider: nope",
      statusCode: 404,
    };

    const { stdout, stderr, exitCode } = await runProxyUrl([...flags, "nope"]);
    expect(stdout).toBe("");
    expect(stderr).toContain("Unknown provider: nope");
    expect(exitCode).toBe(2);
  });
  test("--export keeps a rejected --ttl off stdout with --json", async () => {
    const { stdout, stderr, exitCode } = await runProxyUrl([
      "--json",
      "stripe_link",
      "--export",
      "--ttl",
      "abc",
    ]);

    expect(ipc.calls()).toEqual([]);
    expect(stdout).toBe("");
    expect(stderr).toContain('Invalid --ttl "abc"');
    expect(exitCode).toBe(2);
  });
});
