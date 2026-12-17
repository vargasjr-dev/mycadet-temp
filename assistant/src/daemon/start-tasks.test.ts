import { expect, test } from "bun:test";

import type { StopTask } from "@mycadet/shared/lifecycle";

import { startTasks } from "./start-tasks.js";
import { drainStopTasks } from "./stop-tasks.js";

test("services start once in dependency order and stop in reverse registration order", async () => {
  const events: string[] = [];
  const service = (name: string) => () => {
    events.push(name);
    return () => {
      events.push("stop " + name);
    };
  };
  const ces = service("ces");
  const plugins = service("plugins");
  const ipc = service("ipc");
  const stops: StopTask[] = [];
  await startTasks(
    [service("pid"), ces, ipc, service("sessions"), plugins],
    stops,
    [
      ces,
      plugins,
      async () => {
        events.push("providers");
      },
      ipc,
    ],
  );
  expect(events).toEqual([
    "ces",
    "plugins",
    "providers",
    "ipc",
    "pid",
    "sessions",
  ]);
  events.length = 0;
  await drainStopTasks(stops, "graceful", (err) => {
    throw err;
  });
  expect(events).toEqual([
    "stop plugins",
    "stop sessions",
    "stop ipc",
    "stop ces",
    "stop pid",
  ]);
});

test("a failed socket bind prevents PID publication", async () => {
  let published = false;
  const bind = async () => {
    throw new Error("EADDRINUSE");
  };
  await expect(
    startTasks(
      [
        () => {
          published = true;
        },
        bind,
      ],
      [],
      [bind],
    ),
  ).rejects.toThrow("EADDRINUSE");
  expect(published).toBe(false);
});
