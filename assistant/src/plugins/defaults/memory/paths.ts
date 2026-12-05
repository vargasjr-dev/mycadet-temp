/**
 * The memory plugin's single host-path channel. Every module in this plugin
 * resolves filesystem locations here rather than importing host
 * `util/layout` directly, so the host import below is the plugin's sole
 * path escape, mirroring `logging.ts`.
 *
 * A plain forward is deliberate: `@mycadet/plugin-api` has no workspace-dir
 * facet today (identity facets take the workspace dir as a parameter), and
 * these resolvers also run inside the jobs worker and CLI processes where no
 * plugin bootstrap exists. Centralizing the import keeps a future cutover —
 * a paths facet on the contract, or `InitContext`-provided roots — a
 * one-file change. `getMemoryWorkerPidPath` is the PID-file coordination
 * point shared between the memory worker process entry (`worker.ts`) and its
 * control module (`worker-control.ts`), so it lives in host `util/layout`
 * where both — and any out-of-process consumer — resolve the same path.
 */
import {
  getDataDir as hostGetDataDir,
  getEmbeddingModelsDir as hostGetEmbeddingModelsDir,
  getMemoryWorkerPidPath as hostGetMemoryWorkerPidPath,
  getWorkspaceConfigPath as hostGetWorkspaceConfigPath,
  getWorkspaceDir as hostGetWorkspaceDir,
  getWorkspacePromptPath as hostGetWorkspacePromptPath,
} from "../../../util/layout.js";

export function getWorkspaceDir(): string {
  return hostGetWorkspaceDir();
}

export function getWorkspacePromptPath(file: string): string {
  return hostGetWorkspacePromptPath(file);
}

export function getWorkspaceConfigPath(): string {
  return hostGetWorkspaceConfigPath();
}

export function getDataDir(): string {
  return hostGetDataDir();
}

export function getSandboxWorkingDir(): string {
  return hostGetWorkspaceDir();
}

export function getEmbeddingModelsDir(): string {
  return hostGetEmbeddingModelsDir();
}

export function getMemoryWorkerPidPath(): string {
  return hostGetMemoryWorkerPidPath();
}
