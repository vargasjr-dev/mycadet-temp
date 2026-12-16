import type { StopTask } from "@mycadet/shared/lifecycle";

// Pop before invoking so a timeout can take over the remaining stack without
// repeating the stop that's currently pending. Forced shutdown must never yield.
export async function drainStopTasks(
  tasks: StopTask[],
  mode: "graceful" | "forced",
  onError: (error: unknown) => void,
): Promise<void> {
  let stop: StopTask | undefined;
  while ((stop = tasks.pop())) {
    try {
      const pending = stop();
      if (mode === "graceful") {
        await pending;
      } else {
        pending?.catch(onError);
      }
    } catch (error) {
      onError(error);
    }
  }
}
