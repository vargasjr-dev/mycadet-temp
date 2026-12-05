/** A started task's drain handle: awaited once at shutdown; idempotent. */
export type StopTask = () => Promise<void> | void;

/** A startable task: invoked at boot, returns the stop method to drain. */
// TODO: do this so that tasks that don't have a stop method don't need
// to return an empty `return () => {}` useless wrapper
export type Task = () => (StopTask | Promise<StopTask> | void);
