import { describe, it } from "bun:test";

import { RuleTester } from "eslint";

import rule from "./cli-no-ipc-call.js";

// Register cases directly with Bun without changing other rules' test hooks.
class BunRuleTester extends RuleTester {}
BunRuleTester.describe = describe;
BunRuleTester.it = it;

const FILE = "/repo/assistant/src/cli/commands/example.ts";
const NESTED = "/repo/assistant/src/cli/commands/oauth/example.ts";

const tester = new BunRuleTester({
  languageOptions: { ecmaVersion: 2022, sourceType: "module" },
});
tester.run("cli/no-ipc-call", rule, {
  valid: [
    // Direct invocation of the persistence layer — the replacement.
    {
      filename: FILE,
      code: `async function f() {
            const { listGroups } = await import("../../persistence/group-crud.js");
            return listGroups();
          }`,
    },
    // Test files are exempt — they mock the client to drive actions.
    {
      filename: "/repo/assistant/src/cli/commands/example.test.ts",
      code: `import { cliIpcCall } from "../../ipc/cli-client.js";`,
    },
    // Outside src/cli the rule does not apply.
    {
      filename: "/repo/assistant/src/ipc/cli-client.ts",
      code: `export async function cliIpcCall() {}`,
    },
  ],
  invalid: [
    {
      filename: FILE,
      code: `import { cliIpcCall, exitFromIpcResult } from "../../ipc/cli-client.js";`,
      errors: [{ messageId: "ipcCall" }],
    },
    {
      filename: NESTED,
      code: `import { cliIpcCallBinary } from "../../../ipc/cli-client.js";`,
      errors: [{ messageId: "ipcCall" }],
    },
    {
      filename: FILE,
      code: `cliIpcCall("getContact", {});`,
      errors: [{ messageId: "ipcCall" }],
    },
    {
      filename: FILE,
      code: `client.cliIpcCall("getContact", {});`,
      errors: [{ messageId: "ipcCall" }],
    },
    {
      filename: FILE,
      code: `async function f() {
            const { cliIpcCallStream } = await import("../../ipc/cli-client.js");
          }`,
      errors: [{ messageId: "ipcCall" }],
    },
  ],
});
