/**
 * Reading workspace git history without running anything the workspace says to.
 */

import type { WorkspaceGitService } from "./git-service.js";

/**
 * Diff options that must accompany EVERY history read.
 *
 * `git show` and `git diff` honour repository-controlled helpers by default:
 * a `.gitattributes` entry can select a diff driver, and a `diff.<driver>.
 * textconv` or `diff.<driver>.command` setting names a program git then
 * EXECUTES while rendering the patch. Workspace files and git metadata are
 * writable by model and tool paths, so without these flags merely viewing
 * history would run whatever the workspace asked for, inside the daemon, on
 * behalf of any caller holding `settings.read` (ATL-1238).
 *
 * Applied here rather than at each call site, so a future reader cannot add a
 * git invocation that quietly omits them.
 */
const DIFF_HARDENING = ["--no-textconv", "--no-ext-diff"];

type HistoryReader = Pick<WorkspaceGitService, "runReadOnlyGitWithoutInit">;

/**
 * Run one hardened, non-initializing git read. The subcommand is passed
 * separately because the hardening flags have to follow it.
 */
export async function readGitHistory(
  git: HistoryReader,
  subcommand: "log" | "show",
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  return git.runReadOnlyGitWithoutInit([
    subcommand,
    ...DIFF_HARDENING,
    ...args,
  ]);
}

/**
 * Whether the workspace has squashed older commits, which caps how far back
 * any history can reach. Best-effort: an error here only means the caller
 * loses the caveat, never the history.
 */
export async function hasCompactedHistory(
  git: HistoryReader,
): Promise<boolean> {
  try {
    const { stdout } = await readGitHistory(git, "log", [
      "--format=%s",
      "--max-count=1",
      "--grep=Compacted workspace history",
    ]);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}
