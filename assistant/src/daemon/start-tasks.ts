import type { StopTask, Task } from "@mycadet/shared/lifecycle";

type StartupTask = Task | (() => Promise<void>);

/**
 * Start prerequisites first, then the remaining tasks. A service listed in
 * both runs once. Its position in tasks determines when it shuts down.
 */
export async function startTasks(
  tasks: Task[],
  stops: StopTask[],
  prerequisites: StartupTask[],
): Promise<void> {
  const started = new Map<StartupTask, StopTask>();
  for (const task of new Set([...prerequisites, ...tasks])) {
    const stop = await task();
    if (stop) {
      started.set(task, stop);
    }
  }
  for (const task of tasks) {
    const stop = started.get(task);
    if (stop) {
      stops.push(stop);
      started.delete(task);
    }
  }
  // A prerequisite without an explicit position outlives its dependents.
  stops.unshift(...started.values());
}
