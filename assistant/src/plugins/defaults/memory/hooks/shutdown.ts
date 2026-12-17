/**
 * Memory plugin `shutdown` hook — stop the memory jobs worker and Qdrant, the
 * counterpart of the `init` hook's worker start (via `runMemoryStartup`). Fires
 * through the unified `runHook(HOOKS.SHUTDOWN)` dispatch in the daemon's
 * shutdown sequence, before the DB closes, so the worker stops claiming
 * jobs while teardown proceeds.
 */

import type { HookFunction, ShutdownContext } from "@mycadet/plugin-api";

import { stopWorkspaceSkillMdMtimePoll } from "../../../../daemon/skill-memory-refresh.js";
import { stopQdrantManager } from "../../../../persistence/embeddings/qdrant-manager.js";
import { stopMemoryWorkerProcess } from "../worker-control.js";

const shutdown: HookFunction<ShutdownContext> = async () => {
  stopWorkspaceSkillMdMtimePoll();
  try {
    stopMemoryWorkerProcess();
  } finally {
    await stopQdrantManager();
  }
};

export default shutdown;
