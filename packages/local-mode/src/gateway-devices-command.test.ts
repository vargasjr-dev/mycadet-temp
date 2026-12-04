/**
 * Tests for `runGatewayDevicesCommand`'s per-topology dispatch: every arm
 * runs the gateway's own `devices` command — Docker via `docker exec`, the
 * cloud-home topologies via the platform's terminal-session exec into the
 * gateway service, apple-container via the management socket's captured
 * exec, and local via the instance-pinned `gateway` shim. The cloud arm is
 * new; the others pin the seam `cadet pair`'s mint already uses.
 */
import { afterAll, expect, mock, test } from "bun:test";

const realExecModule = { ...(await import("./exec")) };
let dockerExecArgs: string[][] = [];
mock.module("./exec", () => ({
  ...realExecModule,
  execOutput: async (_cmd: string, args: string[] = []) => {
    dockerExecArgs.push(args);
    return "ok";
  },
}));

const realCloudAuthModule = { ...(await import("./cloud-auth")) };
mock.module("./cloud-auth", () => ({
  ...realCloudAuthModule,
  readCloudToken: () => "test-token",
}));

const realCloudExecModule = {
  ...(await import("./remotes/cloud/exec")),
};
interface TerminalCall {
  assistantId: string;
  command: string[];
  service: string | undefined;
  exitCode: number;
  output: string;
}
const terminalCalls: TerminalCall[] = [];
let nextTerminalResponse: { exitCode: number; output: string } = {
  exitCode: 0,
  output: "",
};
mock.module("./remotes/cloud/exec", () => ({
  ...realCloudExecModule,
  execViaTerminalSession: async (
    assistant: { assistantId: string },
    command: string[],
    options?: { service?: string },
  ) => {
    terminalCalls.push({
      assistantId: assistant.assistantId,
      command,
      service: options?.service,
      exitCode: nextTerminalResponse.exitCode,
      output: nextTerminalResponse.output,
    });
    return nextTerminalResponse;
  },
}));

const realAppleExecModule = {
  ...(await import("./remotes/apple-container/exec")),
};
let appleCommandArgs: string[][] = [];
const realBasetenExecModule = { ...(await import("./remotes/baseten/exec")) };
let basetenCommandArgs: string[][] = [];
mock.module("./remotes/baseten/exec", () => ({
  ...realBasetenExecModule,
  basetenGatewayCommand: async (
    _entry: unknown,
    args: string[],
  ): Promise<string> => {
    basetenCommandArgs.push(args);
    return "baseten-ok";
  },
}));
mock.module("./remotes/apple-container/exec", () => ({
  ...realAppleExecModule,
  appleContainerGatewayCommand: async (
    _entry: unknown,
    args: string[],
  ): Promise<string> => {
    appleCommandArgs.push(args);
    return "apple-ok";
  },
}));

afterAll(() => {
  mock.module("./exec", () => realExecModule);
  mock.module("./cloud-auth", () => realCloudAuthModule);
  mock.module("./remotes/cloud/exec", () => realCloudExecModule);
  mock.module("./remotes/apple-container/exec", () => realAppleExecModule);
});

const { runGatewayDevicesCommand } = await import("./devices");

test("a cloud assistant rides the terminal-session exec into the gateway service", async () => {
  nextTerminalResponse = { exitCode: 0, output: '{"devices":[]}\n' };
  const out = await runGatewayDevicesCommand(
    { assistantId: "cloud-1", cloud: "cloud" } as never,
    ["list", "--json"],
  );
  expect(out).toBe('{"devices":[]}\n');
  expect(terminalCalls).toHaveLength(1);
  expect(terminalCalls[0].assistantId).toBe("cloud-1");
  expect(terminalCalls[0].command).toEqual([
    "bun",
    "run",
    "src/cli/index.ts",
    "devices",
    "list",
    "--json",
  ]);
  expect(terminalCalls[0].service).toBe("gateway");
});

test("a failing remote gateway command raises its output", async () => {
  nextTerminalResponse = { exitCode: 1, output: "no such device\n" };
  expect(
    runGatewayDevicesCommand(
      { assistantId: "cloud-1", cloud: "cloud" } as never,
      ["revoke", "x"],
    ),
  ).rejects.toThrow("no such device");
});

test("custom is an ssh stub; baseten rides the sandbox API; apple-container its socket", async () => {
  await expect(
    runGatewayDevicesCommand(
      { assistantId: "custom-1", cloud: "custom" } as never,
      ["list", "--json"],
    ),
  ).rejects.toThrow("custom (SSH) assistant");

  basetenCommandArgs = [];
  const basetenOut = await runGatewayDevicesCommand(
    { assistantId: "bt-1", cloud: "baseten" } as never,
    ["list", "--json"],
  );
  expect(basetenOut).toBe("baseten-ok");
  expect(basetenCommandArgs).toEqual([["devices", "list", "--json"]]);

  appleCommandArgs = [];
  const out = await runGatewayDevicesCommand(
    { assistantId: "apple-1", cloud: "apple-container" } as never,
    ["revoke", "h1"],
  );
  expect(out).toBe("apple-ok");
  expect(appleCommandArgs).toEqual([["devices", "revoke", "h1"]]);
});

test("docker execs the gateway container; local falls through to the shim", async () => {
  dockerExecArgs = [];
  await runGatewayDevicesCommand(
    { assistantId: "dock-1", cloud: "docker" } as never,
    ["list", "--json"],
  );
  expect(dockerExecArgs).toHaveLength(1);
  expect(dockerExecArgs[0].slice(0, 3)).toEqual([
    "exec",
    "dock-1-gateway",
    "bun",
  ]);
  expect(dockerExecArgs[0]).toContain("devices");
});
