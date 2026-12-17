/** A started task's drain handle: awaited once at shutdown; idempotent. */
export type StopTask = () => Promise<void> | void;

/** A startable task: invoked at boot, returns the stop method to drain —
 * or nothing for tasks with nothing to drain. */
export type Task = () => StopTask | void | Promise<StopTask | void>;
