import { afterAll, beforeEach, expect, mock, test } from "bun:test";

// Snapshot the real modules before mocking so the module-scoped `afterAll`
// can restore them — bun runs every test file in one process with a shared
// loader, and `mock.restore()` does not undo `mock.module()`.
const realExecModule = { ...(await import("./exec")) };

/**
 * The docker sleep leg narrates its own progress: the unsupported `--wait`
 * note when asked to wait, and the containers-stopped line once the group
 * is down. The exec fake lets every inspect see a running container that
 * stops on the first poll.
 */
let inspectStatus: string;

const execMock = mock(
  async (cmd: string, args: string[] = []): Promise<void> => {
    if (cmd !== "docker") throw new Error(`unexpected command: ${cmd}`);
    void args;
  },
);
const execOutputMock = mock(async (_cmd: string, args: string[] = []) => {
  if (args[1] !== "inspect") throw new Error(`unexpected: ${args[1]}`);
  if (args[3] === "{{.State.Status}}") return inspectStatus;
  if (args[3] === "{{.State.Running}}") return "false";
  throw new Error(`unexpected inspect format: ${args[3]}`);
});

mock.module("./exec", () => ({
  ...realExecModule,
  exec: execMock,
  execOutput: execOutputMock,
}));

afterAll(() => {
  mock.module("./exec", () => realExecModule);
});

import type { LockfileAssistant } from "./lockfile-contract";
import { sleepDocker } from "./remotes/docker/sleep";

const entry: LockfileAssistant = {
  assistantId: "docker-1",
  cloud: "docker",
  port: 7830,
};

beforeEach(() => {
  execMock.mockReset();
  execOutputMock.mockReset();
  execOutputMock.mockImplementation(async (_cmd, args = []) => {
    if (args[1] !== "inspect") throw new Error(`unexpected: ${args[1]}`);
    if (args[3] === "{{.State.Status}}") return inspectStatus;
    if (args[3] === "{{.State.Running}}") return "false";
    throw new Error(`unexpected inspect format: ${args[3]}`);
  });
  inspectStatus = "running";
});

test("the docker leg narrates the containers-stopped line itself", async () => {
  const lines: string[] = [];
  await sleepDocker(entry, {
    reporter: {
      log: (line) => lines.push(line),
      warn: () => {},
      error: () => {},
      progress: () => {},
    },
  });

  // Per-container progress (each `docker stop` can wait out a grace period)
  // followed by the group-down line the leg has always narrated.
  expect(lines).toEqual([
    "Stopping docker-1-assistant...",
    "Stopped docker-1-assistant.",
    "Stopping docker-1-gateway...",
    "Stopped docker-1-gateway.",
    "Stopping docker-1-credential-executor...",
    "Stopped docker-1-credential-executor.",
    "Docker containers stopped.",
  ]);
});

test("the docker leg stays silent for headless hosts (no log)", async () => {
  await sleepDocker(entry, {});
  expect(execMock).toHaveBeenCalled();
});

test("a missing container is skipped", async () => {
  execOutputMock.mockImplementation(async (_cmd, args = []) => {
    if (args[0] === "container") throw new Error("No such container: x");
    throw new Error("no such object: x");
  });
  await sleepDocker(entry, {});
  expect(execMock).not.toHaveBeenCalled();
});
