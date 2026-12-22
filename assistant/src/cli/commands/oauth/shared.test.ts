/**
 * CLI plumbing tests for `assistant/src/cli/commands/oauth/`.
 *
 * The oauth CLI commands are thin wrappers around `cliIpcCall(...)`; daemon
 * route handlers in `runtime/routes/oauth-commands-routes.ts` execute the
 * actual work. Tests here focus on argument handling and helpers that live
 * entirely in the CLI process.
 *
 * What lives here today:
 *   - `requirePlatformConnection` helper — gates managed-mode operations on
 *     a connected platform; used by multiple oauth subcommands.
 *
 * Daemon-side coverage of the IPC endpoints lives in
 * `oauth-commands-routes.test.ts`. Underlying store and token-refresh logic
 * is covered by `oauth-store.test.ts` and `credential-vault.test.ts`.
 *
 * Follow-up opportunities for CLI-layer coverage:
 *   - `exitFromIpcResult` exit-code mapping
 *   - `shouldOutputJson` / `writeOutput` output formatting
 *   - per-subcommand argument parsing & help text
 */

import { afterEach, describe, expect, test } from "bun:test";

import { Command } from "commander";

import { useMemorySecureKeyMap } from "../../../__tests__/helpers/secure-keys.js";
import { mockHttp } from "../../../__tests__/requests-mock.js";
import { setCloudAssistantId } from "../../../config/env.js";
import { credentialKey } from "../../../security/credential-key.js";
const keys = useMemorySecureKeyMap();
afterEach(() => {
  keys.clear();
  setCloudAssistantId(undefined);
});

const { requirePlatformConnection } = await import("./shared.js");

// ---------------------------------------------------------------------------
// requirePlatformConnection
// ---------------------------------------------------------------------------

describe("requirePlatformConnection", () => {
  test("returns false and writes error when not connected", async () => {
    const stdoutChunks: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: unknown) => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : String(chunk));
      return true;
    };
    process.exitCode = 0;

    try {
      const cmd = new Command();
      cmd.option("--json");
      cmd.parse(["node", "test", "--json"]);
      const result = await requirePlatformConnection(cmd);
      expect(result).toBe(false);
      expect(process.exitCode).toBe(1);
      const output = stdoutChunks.join("");
      const parsed = JSON.parse(output);
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toContain("cadet cloud connect");
      expect(parsed.error).toContain("Not connected");
    } finally {
      process.stdout.write = originalWrite;
      process.exitCode = 0;
    }
  });

  test("returns true when client can be created (even without assistant ID)", async () => {
    keys.set(credentialKey("cadet", "assistant_api_key"), "key");
    mockHttp().on("POST", "/v1/internal/assistants/validate/", { status: 401 });
    process.exitCode = 0;

    const cmd = new Command();
    cmd.option("--json");
    cmd.parse(["node", "test", "--json"]);
    const result = await requirePlatformConnection(cmd);
    expect(result).toBe(true);
    expect(process.exitCode).toBe(0);
  });

  test("returns true when client can be created with assistant ID", async () => {
    keys.set(credentialKey("cadet", "assistant_api_key"), "key");
    setCloudAssistantId("asst-456");
    process.exitCode = 0;

    const cmd = new Command();
    cmd.option("--json");
    cmd.parse(["node", "test", "--json"]);
    const result = await requirePlatformConnection(cmd);
    expect(result).toBe(true);
    expect(process.exitCode).toBe(0);
  });
});
