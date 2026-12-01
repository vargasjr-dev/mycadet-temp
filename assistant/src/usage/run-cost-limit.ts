/**
 * Smallest per-run spending limit, in USD, that a schedule or the heartbeat
 * accepts. A leaf module so config schemas can share the bound without
 * importing the usage ledger.
 */
export const MIN_RUN_COST_LIMIT_USD = 0.01;
