import { existsSync } from "node:fs";
import { lstat, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { minimatch } from "minimatch";

import { getErrorCode } from "../../../util/error-details.js";
import { ensureDir } from "../../../util/fs.js";
import { surrogateSafeWindow } from "../../../util/unicode.js";
import { isAbortLikeError } from "../abort.js";
import { applyEdit, applyEdits } from "./edit-engine.js";
import {
  type FsError,
  ioError,
  matchAmbiguous,
  matchNotFound,
  notADirectory,
  notAFile,
  notFound,
  pathNotAbsolute,
  sizeLimitExceeded,
} from "./errors.js";
import type { PathFailureReason, PathResult } from "./path-policy.js";
import { checkContentSize, checkFileSizeOnDisk } from "./size-guard.js";
import type {
  EditInput,
  EditResult,
  ListInput,
  ListResult,
  MultiEditInput,
  MultiEditResult,
  ReadInput,
  ReadResult,
  WriteInput,
  WriteResult,
} from "./types.js";

// ---------------------------------------------------------------------------
// Path policy hook
// ---------------------------------------------------------------------------

/**
 * A function that validates a raw path and returns a resolved absolute path
 * or an error string. Both sandbox and host policies satisfy this shape.
 */
export type PathPolicy = (
  rawPath: string,
  options?: { mustExist?: boolean },
) => PathResult;

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

// Serialize mutations per resolved path. The agent loop executes sibling
// tool calls in parallel, and the async read -> apply -> write window would
// otherwise let two edits of the same file both read the same old content and
// have the later write silently drop the earlier edit (the previous
// synchronous service made each mutation atomic within the event loop).
const fileWriteLocks = new Map<string, Promise<void>>();

async function withFileWriteLock<T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = fileWriteLocks.get(filePath) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  fileWriteLocks.set(filePath, tail);
  void tail.then(() => {
    if (fileWriteLocks.get(filePath) === tail) {
      fileWriteLocks.delete(filePath);
    }
  });
  return run;
}

function pathError(
  path: string,
  reason: PathFailureReason,
  detail: string,
): FsError {
  switch (reason) {
    case "not_absolute":
      return pathNotAbsolute(path);
    case "out_of_bounds":
      return { code: "PATH_OUT_OF_BOUNDS", message: detail, path };
    case "denied":
      return { code: "PATH_OUT_OF_BOUNDS", message: detail, path };
  }
}

/**
 * Characters returned by a read that names no `max_chars`, and the ceiling for
 * one that does. File reads are exempt from the result-time spool pass
 * (`RESULT_TIME_SPOOL_EXEMPT_TOOLS` in `context/tool-result-spool.ts`), so the
 * full window reaches the model for the turn that read it; the post-turn pass
 * compacts oversized results to recoverable stubs at turn end, and the
 * `tool-result-truncate` plugin bounds any single result against the model's
 * context window.
 */
export const READ_CHAR_BUDGET = 100_000;

/**
 * Trailing marker appended when a read stops short of the end of the file. A
 * model that cannot tell a window from a whole file reasons about code it
 * never saw.
 */
function truncationNotice(
  start: number,
  end: number,
  totalChars: number,
): string {
  return `\n\n[Truncated: characters ${start}-${end} of ${totalChars}. Read on with start_index=${end}.]`;
}

export class FileSystemOps {
  private policy: PathPolicy;
  private sizeLimit: number | undefined;

  constructor(policy: PathPolicy, options?: { sizeLimit?: number }) {
    this.policy = policy;
    this.sizeLimit = options?.sizeLimit;
  }

  // -------------------------------------------------------------------------
  // Read
  // -------------------------------------------------------------------------

  async readFileSafe(input: ReadInput): Promise<ReadResult> {
    const pathCheck = this.policy(input.path, { mustExist: true });
    if (!pathCheck.ok) {
      return {
        ok: false,
        error: pathError(input.path, pathCheck.reason, pathCheck.error),
      };
    }
    const filePath = pathCheck.resolved;

    if (!existsSync(filePath)) {
      return { ok: false, error: notFound(filePath) };
    }

    const pathStat = await stat(filePath);
    if (!pathStat.isFile()) {
      return { ok: false, error: notAFile(filePath) };
    }

    const sizeErr = await checkFileSizeOnDisk(filePath, this.sizeLimit);
    if (sizeErr) {
      return { ok: false, error: sizeLimitExceeded(filePath, sizeErr) };
    }

    try {
      const raw = await readFile(filePath, "utf-8");

      // A ceiling, not just a default: an uncapped `max_chars` would put an
      // arbitrarily large file inline in a single result.
      const maxChars = Math.min(
        READ_CHAR_BUDGET,
        Math.max(0, input.maxChars ?? READ_CHAR_BUDGET),
      );
      const { start, end } = surrogateSafeWindow(
        raw.length,
        (i) => raw.charCodeAt(i),
        input.startIndex ?? 0,
        maxChars,
      );
      const window = raw.slice(start, end);

      // An empty window means the caller paged past the end or asked for
      // nothing, which is not a truncated read.
      const content =
        window.length > 0 && end < raw.length
          ? window + truncationNotice(start, end, raw.length)
          : window;

      return { ok: true, value: { content } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: ioError(filePath, msg) };
    }
  }

  // -------------------------------------------------------------------------
  // Write
  // -------------------------------------------------------------------------

  async writeFileSafe(input: WriteInput): Promise<WriteResult> {
    const pathCheck = this.policy(input.path, { mustExist: false });
    if (!pathCheck.ok) {
      return {
        ok: false,
        error: pathError(input.path, pathCheck.reason, pathCheck.error),
      };
    }
    const filePath = pathCheck.resolved;

    const sizeErr = checkContentSize(input.content, filePath, this.sizeLimit);
    if (sizeErr) {
      return { ok: false, error: sizeLimitExceeded(filePath, sizeErr) };
    }

    return withFileWriteLock(filePath, async (): Promise<WriteResult> => {
      try {
        // Before `ensureDir`, which creates parent directories: a stopped turn
        // must not leave a directory tree behind for a file it never wrote.
        // Acquiring the write lock above is an await, so this is the first
        // point after it.
        input.signal?.throwIfAborted();
        ensureDir(dirname(filePath));

        let oldContent = "";
        const isNewFile = !existsSync(filePath);
        if (!isNewFile) {
          try {
            oldContent = await readFile(filePath, "utf-8");
          } catch {
            // Unreadable existing file - keep oldContent as empty string.
          }
        }

        input.signal?.throwIfAborted();
        await writeFile(filePath, input.content);

        return {
          ok: true,
          value: {
            filePath,
            isNewFile,
            oldContent,
            newContent: input.content,
          },
        };
      } catch (err) {
        // A cancelled turn is not an IO failure. Reporting it as one would
        // have the model treat a stop as a disk problem and retry the write.
        if (isAbortLikeError(err)) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: ioError(filePath, msg) };
      }
    });
  }

  // -------------------------------------------------------------------------
  // Edit
  // -------------------------------------------------------------------------

  async editFileSafe(input: EditInput): Promise<EditResult> {
    return this.rewriteFile(input, (content, filePath) => {
      if (input.oldString.length === 0) {
        return { ok: false, error: matchNotFound(filePath) };
      }
      const result = applyEdit(
        content,
        input.oldString,
        input.newString,
        input.replaceAll,
      );
      if (!result.ok) {
        return {
          ok: false,
          error:
            result.reason === "not_found"
              ? matchNotFound(filePath)
              : matchAmbiguous(filePath, result.matchCount),
        };
      }
      return {
        ok: true,
        updatedContent: result.updatedContent,
        value: {
          matchCount: result.matchCount,
          matchMethod: result.matchMethod,
          similarity: result.similarity,
          actualOld: result.actualOld,
          actualNew: result.actualNew,
        },
      };
    });
  }

  /**
   * Several edits to one file in one write: each applies to the result of
   * the one before, and when any of them fails to match the file is left
   * untouched and the error names that edit.
   */
  async editFileManySafe(input: MultiEditInput): Promise<MultiEditResult> {
    return this.rewriteFile(input, (content, filePath) => {
      const result = applyEdits(content, input.edits);
      if (!result.ok) {
        const base =
          result.failure.reason === "not_found"
            ? matchNotFound(filePath)
            : matchAmbiguous(filePath, result.failure.matchCount);
        return {
          ok: false,
          error: {
            ...base,
            message: `Edit ${result.index + 1} of ${input.edits.length}: ${base.message} No edits were made.`,
          },
        };
      }
      return {
        ok: true,
        updatedContent: result.updatedContent,
        value: {
          applied: result.applied.map((edit) => ({
            matchCount: edit.matchCount,
            matchMethod: edit.matchMethod,
            similarity: edit.similarity,
            actualOld: edit.actualOld,
            actualNew: edit.actualNew,
          })),
        },
      };
    });
  }

  /**
   * Read a file, compute its new content, and write it back, all under the
   * file's write lock so a parallel edit cannot interleave.
   */
  private async rewriteFile<T>(
    input: { path: string; signal?: AbortSignal },
    transform: (
      content: string,
      filePath: string,
    ) =>
      | { ok: true; updatedContent: string; value: T }
      | { ok: false; error: FsError },
  ): Promise<
    | {
        ok: true;
        value: T & { filePath: string; oldContent: string; newContent: string };
      }
    | { ok: false; error: FsError }
  > {
    const pathCheck = this.policy(input.path, { mustExist: true });
    if (!pathCheck.ok) {
      return {
        ok: false,
        error: pathError(input.path, pathCheck.reason, pathCheck.error),
      };
    }
    const filePath = pathCheck.resolved;

    return withFileWriteLock(filePath, async () => {
      // Size-check the file on disk (swallow ENOENT - the read below gives a
      // clearer error)
      try {
        const sizeErr = await checkFileSizeOnDisk(filePath, this.sizeLimit);
        if (sizeErr) {
          return { ok: false, error: sizeLimitExceeded(filePath, sizeErr) };
        }
      } catch {
        // Fall through - the read below will surface NOT_FOUND.
      }

      let content: string;
      try {
        content = await readFile(filePath, "utf-8");
      } catch (err) {
        const code =
          err instanceof Error && "code" in err ? getErrorCode(err) : undefined;
        if (code === "EISDIR") {
          return { ok: false, error: notAFile(filePath) };
        }
        if (code === "ENOENT") {
          return { ok: false, error: notFound(filePath) };
        }
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: ioError(filePath, msg) };
      }

      const result = transform(content, filePath);
      if (!result.ok) {
        return result;
      }

      input.signal?.throwIfAborted();

      try {
        await writeFile(filePath, result.updatedContent);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: ioError(filePath, msg) };
      }

      return {
        ok: true,
        value: {
          ...result.value,
          filePath,
          oldContent: content,
          newContent: result.updatedContent,
        },
      };
    });
  }

  // -------------------------------------------------------------------------
  // List
  // -------------------------------------------------------------------------

  async listDirSafe(input: ListInput): Promise<ListResult> {
    const pathCheck = this.policy(input.path, { mustExist: true });
    if (!pathCheck.ok) {
      return {
        ok: false,
        error: pathError(input.path, pathCheck.reason, pathCheck.error),
      };
    }
    const resolved = pathCheck.resolved;

    if (!existsSync(resolved)) {
      return { ok: false, error: notFound(resolved) };
    }

    const pathStat = await stat(resolved);
    if (!pathStat.isDirectory()) {
      return { ok: false, error: notADirectory(resolved) };
    }

    try {
      let entries = await readdir(resolved, { withFileTypes: true });

      if (input.glob) {
        const pattern = input.glob;
        entries = entries.filter((e) => minimatch(e.name, pattern));
      }

      // Sort: directories first (alphabetical), then files (alphabetical)
      const dirs = entries
        .filter((e) => e.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));
      const files = entries
        .filter((e) => !e.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));
      const sorted = [...dirs, ...files];

      const MAX_ENTRIES = 500;
      const truncated = sorted.length > MAX_ENTRIES;
      const visible = sorted.slice(0, MAX_ENTRIES);

      const lines = await Promise.all(
        visible.map(async (entry) => {
          if (entry.isDirectory()) {
            return `${entry.name}/`;
          }
          if (entry.isSymbolicLink()) {
            return `${entry.name}@`;
          }
          const fileStat = await lstat(join(resolved, entry.name));
          return `${entry.name}  ${formatSize(fileStat.size)}`;
        }),
      );

      if (truncated) {
        lines.push(
          `\n... and ${sorted.length - MAX_ENTRIES} more entries (use glob to filter)`,
        );
      }

      return { ok: true, value: { listing: lines.join("\n") } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: ioError(resolved, msg) };
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
