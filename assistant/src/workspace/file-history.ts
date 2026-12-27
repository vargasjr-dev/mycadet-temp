/**
 * Past versions of one workspace file, read from the workspace git repository,
 * and putting one of them back.
 *
 * The workspace commits itself after every turn and on a timer, so earlier
 * versions are already kept. Two limits follow from that: several edits
 * between two commits are one version, and history older than the retention
 * window is squashed, so this is recent history and not a complete record.
 *
 * Reads come from HTTP GETs, so they must not create the repository: they go
 * through `runReadOnlyGitWithoutInit` and report no history when there is none.
 */

import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { getWorkspaceDir } from "../util/layout.js";
import { getLogger } from "../util/logger.js";
import { getWorkspaceGitService } from "./git-service.js";
import { hasCompactedHistory, readGitHistory } from "./history-read.js";

const log = getLogger("file-history");

const MAX_VERSIONS = 50;

/** ASCII unit separator: cannot occur in a hash or a timestamp. */
const FIELD = "\u001f";

const REGULAR_FILE_MODES = new Set(["100644", "100755"]);

/** The file as one commit left it. */
export interface FileVersion {
  /** Commit that produced this version. */
  id: string;
  /** ISO-8601 commit time. */
  changedAt: string;
  /** Lines added and removed. Null for binary files. */
  added: number | null;
  removed: number | null;
  /** The commit deleted the file, so there is nothing to restore. */
  deleted: boolean;
  /** The file on disk has exactly these contents. */
  current: boolean;
}

export interface FileHistory {
  /** Newest first. */
  versions: FileVersion[];
  /** Older versions were squashed away, or left out of a long list. */
  truncated: boolean;
}

/** Why a version was not put back. Nothing was changed. */
type RestoreRefusal = "not-found" | "unsaved-current";

/** Treat wildcard characters in filenames literally. */
function literalPathspec(path: string): string {
  return `:(literal)${path}`;
}

/** The id git gives these bytes, for comparing a file to a stored version. */
function blobId(contents: Buffer): string {
  return createHash("sha1")
    .update(`blob ${contents.byteLength}\0`)
    .update(contents)
    .digest("hex");
}

// Only a missing file is safe to recreate. Refuse unreadable files, links
// and oversized files instead of treating them as missing.
function blobIdOnDisk(path: string): string | undefined | null {
  const absolute = join(getWorkspaceDir(), path);
  try {
    const stat = lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat) {
      return undefined;
    }
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > getWorkspaceGitService(getWorkspaceDir()).maxFileSizeBytes()
    ) {
      return null;
    }
    return blobId(readFileSync(absolute));
  } catch {
    return null;
  }
}

/** List recent versions of `path`, a workspace-relative path. */
export async function getFileHistory(path: string): Promise<FileHistory> {
  const git = getWorkspaceGitService(getWorkspaceDir());
  let stdout: string;
  try {
    ({ stdout } = await readGitHistory(git, "log", [
      `--format=%H${FIELD}%cI`,
      "--raw",
      "--numstat",
      "--no-abbrev",
      "--no-renames",
      `--max-count=${MAX_VERSIONS + 1}`,
      "--",
      literalPathspec(path),
      // A directory path must never include child files in the result.
      `:(exclude,literal)${path}/`,
    ]));
  } catch (err) {
    log.warn({ err, path }, "git log failed; no file history");
    return { versions: [], truncated: false };
  }

  const onDisk = blobIdOnDisk(path);
  const versions: FileVersion[] = [];
  for (const line of stdout.split("\n")) {
    if (line.includes(FIELD)) {
      const [id = "", changedAt = ""] = line.split(FIELD);
      versions.push({
        id,
        changedAt,
        added: null,
        removed: null,
        deleted: false,
        current: false,
      });
      continue;
    }
    const version = versions.at(-1);
    if (!version) {
      continue;
    }
    // `:<old mode> <new mode> <old blob> <new blob> <status>\t<path>`
    const raw = /^:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) ([A-Z])/.exec(line);
    if (raw) {
      version.deleted = raw[2] === "D";
      version.current = raw[1] === onDisk;
      continue;
    }
    // `<added>\t<removed>\t<path>`, with `-` for both when binary.
    const counts = /^(\d+)\t(\d+)\t/.exec(line);
    if (counts) {
      version.added = Number(counts[1]);
      version.removed = Number(counts[2]);
    }
  }

  return {
    versions: versions.slice(0, MAX_VERSIONS),
    truncated:
      versions.length > MAX_VERSIONS || (await hasCompactedHistory(git)),
  };
}

/**
 * The unified diff a version made to `path`. Null when there is none to show:
 * the version is gone, or the diff is too large to read.
 */
export async function getFileVersionDiff(
  path: string,
  versionId: string,
): Promise<string | null> {
  const git = getWorkspaceGitService(getWorkspaceDir());
  try {
    const { stdout } = await readGitHistory(git, "show", [
      "--format=",
      "--no-renames",
      `${versionId}^{commit}`,
      "--",
      literalPathspec(path),
      `:(exclude,literal)${path}/`,
    ]);
    return stdout || null;
  } catch (err) {
    log.warn({ err, path, versionId }, "git show failed; no diff");
    return null;
  }
}

/**
 * Put a past version of `path` back, through `write`.
 *
 * The current contents are committed first, so a restore can itself be undone.
 * If they cannot be (the file is ignored, or over the size limit), nothing is
 * restored.
 */
export async function restoreFileVersion(
  path: string,
  versionId: string,
  write: (contents: Buffer) => void,
): Promise<RestoreRefusal | undefined> {
  const git = getWorkspaceGitService(getWorkspaceDir());
  const stored = await storedBlob(versionId, path);
  if (!stored) {
    return "not-found";
  }
  const onDisk = blobIdOnDisk(path);
  if (onDisk === null) {
    return "unsaved-current";
  }
  if (onDisk === stored) {
    return undefined;
  }

  const contents = await git.readBlob(stored);
  let restored = false;
  await git.runWithMutex(async (exec) => {
    // --only leaves unrelated changes (even staged ones) alone.
    const file = literalPathspec(path);
    async function commit(message: string) {
      await exec(["add", "--intent-to-add", "--", file]);
      await exec(["commit", "--only", "-m", message, "--", file]);
    }

    if (onDisk !== undefined && onDisk !== (await storedBlob("HEAD", path))) {
      try {
        await commit(`Before restoring ${path}`);
      } catch (err) {
        log.warn({ err, path }, "Could not save current file");
        return;
      }
      if (onDisk !== (await storedBlob("HEAD", path))) {
        return;
      }
    }

    // Another editor may have written to the file while Git was running.
    if (blobIdOnDisk(path) !== onDisk) {
      return;
    }
    write(contents);
    restored = true;
    try {
      await commit(`Restored ${path}`);
    } catch (err) {
      log.warn({ err, path }, "Failed to commit a restored file");
    }
  });
  return restored ? undefined : "unsaved-current";
}

/** The blob `path` had in a commit, if it was a regular file there. */
async function storedBlob(
  commit: string,
  path: string,
): Promise<string | undefined> {
  const git = getWorkspaceGitService(getWorkspaceDir());
  try {
    const { stdout } = await git.runReadOnlyGitWithoutInit([
      "--literal-pathspecs",
      "ls-tree",
      "-lz",
      commit,
      "--",
      path,
    ]);
    const entry = /^(\d+) blob ([0-9a-f]+) +([0-9]+)\t/.exec(stdout);
    return entry?.[1] &&
      REGULAR_FILE_MODES.has(entry[1]) &&
      Number(entry[3]) <= git.maxFileSizeBytes()
      ? entry[2]
      : undefined;
  } catch {
    return undefined;
  }
}
