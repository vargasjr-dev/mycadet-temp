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
// A namespace import (not named imports) so tests that mock `util/layout`
// with a subset of its exports don't fail this module's import link — each
// forward resolves its function at call time.
// eslint-disable-next-line no-restricted-syntax -- seam work owns the conversion
import * as hostPlatform from "../../../util/layout.js";

export function getWorkspaceDir(): string {
  return hostPlatform.getWorkspaceDir();
}

export function getWorkspacePromptPath(file: string): string {
  return hostPlatform.getWorkspacePromptPath(file);
}

export function getWorkspaceConfigPath(): string {
  return hostPlatform.getWorkspaceConfigPath();
}

export function getDataDir(): string {
  return hostPlatform.getDataDir();
}

export function getSandboxWorkingDir(): string {
  return hostPlatform.getWorkspaceDir();
}

export function getEmbeddingModelsDir(): string {
  return hostPlatform.getEmbeddingModelsDir();
}

export function getMemoryWorkerPidPath(): string {
  return hostPlatform.getMemoryWorkerPidPath();
}
