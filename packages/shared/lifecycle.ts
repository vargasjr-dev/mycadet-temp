/**
 * The process lifecycle contract shared by every entrypoint that starts
 * background work (gateway, assistant daemon). The entrypoint initializes
 * its stores, then starts a list of tasks; each task returns its own stop
 * method, and the shutdown handler drains those stops.
 */

/**
 * A started task's drain handle. Awaited exactly once by the process
 * shutdown; implementations must be idempotent — stopping an already-
 * stopped task is a no-op.
 */
export type StopTask = () => Promise<void> | void;

/**
 * A startable background task. Invoked once during process startup, after
 * initialization completes (e.g. after the DB is up); the start returns the
 * stop method the shutdown drain awaits.
 *
 * The gateway entrypoint is the reference implementation
 * (gateway/src/index.ts); the assistant daemon adopts the pattern task by
 * task (assistant/src/daemon/lifecycle.ts).
 */
export type Task = () => StopTask | Promise<StopTask>;
