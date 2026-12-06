import { expect, test } from "bun:test";

// eslint's RuleTester registers cases through the global describe/it, which
// bun test does not collect when the module loads. Run the tester inside one
// bun test with stubbed globals and assert on the collected failures.
test("cli/no-ipc-call flags the cliIpcCall family inside src/cli only", async () => {
  const { RuleTester } = await import("eslint");
  const rule = (await import("./cli-no-ipc-call.js")).default;

  const FILE = "/repo/assistant/src/cli/commands/example.ts";
  const NESTED = "/repo/assistant/src/cli/commands/oauth/example.ts";

  let ran = 0;
  const failures: string[] = [];
  const originalDescribe = globalThis.describe;
  const originalIt = globalThis.it;
  globalThis.describe = ((_name: string, fn: () => void) => {
    fn();
  }) as typeof describe;
  globalThis.it = ((_name: string, fn: () => void) => {
    ran++;
    try {
      fn();
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
    }
  }) as typeof it;

  try {
    const tester = new RuleTester({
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
  } finally {
    globalThis.describe = originalDescribe;
    globalThis.it = originalIt;
  }

  expect(ran).toBe(8);
  expect(failures).toEqual([]);
});
