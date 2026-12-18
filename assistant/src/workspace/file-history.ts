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

/** A pathspec that matches only `path`, whatever characters it contains. */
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

/**
 * The blob id of the file on disk. Undefined when it is missing or is not a
 * regular file: git stores a symlink's target rather than what it points at.
 */
function blobIdOnDisk(path: string): string | undefined {
  const absolute = join(getWorkspaceDir(), path);
  try {
    return lstatSync(absolute).isFile()
      ? blobId(readFileSync(absolute))
      : undefined;
  } catch {
    return undefined;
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
      versionId,
      "--",
      literalPathspec(path),
    ]);
    return stdout.trim() || null;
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
  const contents = await git.readBlob(stored);

  const onDisk = blobIdOnDisk(path);
  if (onDisk === stored) {
    return undefined;
  }
  if (onDisk !== undefined && onDisk !== (await storedBlob("HEAD", path))) {
    await git.commitIfDirty(() => ({ message: `Before restoring ${path}` }), {
      bypassBreaker: true,
    });
    if (onDisk !== (await storedBlob("HEAD", path))) {
      return "unsaved-current";
    }
  }

  write(contents);
  try {
    await git.commitIfDirty(() => ({ message: `Restored ${path}` }), {
      bypassBreaker: true,
    });
  } catch (err) {
    // The file is back, and the next automatic commit will record it.
    log.warn({ err, path }, "Failed to commit a restored file");
  }
  return undefined;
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
      "-z",
      commit,
      "--",
      path,
    ]);
    const entry = /^(\d+) blob ([0-9a-f]+)\t/.exec(stdout);
    return entry?.[1] && REGULAR_FILE_MODES.has(entry[1])
      ? entry[2]
      : undefined;
  } catch {
    return undefined;
  }
}
