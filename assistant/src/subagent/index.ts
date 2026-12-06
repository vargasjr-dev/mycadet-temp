// TODO: Delete these re-exports, update consuming imports
export {
  mergeSkillIds,
  SubagentAbortedError,
  SubagentSpawnCancelledError,
  subagentStateFromRecord,
} from "./manager.js";
export type { SubagentRole } from "./types.js";
export {
  normalizeSubagentLabel,
  settleUnsupervisedStatus,
  SUBAGENT_ROLE_REGISTRY,
  TERMINAL_STATUSES,
} from "./types.js";

// TODO: Delete this file, move all logic into manager
import { getLogger } from "../util/logger.js";
import { SubagentManager } from "./manager.js";

const log = getLogger("subagent-manager");

/** Singleton SubagentManager instance shared across the daemon. */
let _instance: SubagentManager | null = null;

export function getSubagentManager(): SubagentManager {
  if (!_instance) {
    _instance = new SubagentManager();
  }
  return _instance;
}

/**
 * Rehydrate subagent records persisted by a prior run: load terminal
 * subagents so `subagent_read`/`getState` keep working post-restart, and mark
 * any that were still in flight when the process died as `interrupted` (we do
 * not auto-resume). Mirrors the workflow-run reconciliation; never blocks
 * startup, and runs before the scheduler so no new spawn races it.
 */
export function startSubagentManager(): void {
  try {
    const { rehydrated, interrupted } = getSubagentManager().rehydrateFromDb();
    if (rehydrated > 0) {
      log.info(
        { rehydrated, interrupted },
        "Rehydrated subagent records from a prior run",
      );
    }
  } catch (err) {
    log.error({ err }, "Subagent rehydration failed — continuing startup");
  }
}
