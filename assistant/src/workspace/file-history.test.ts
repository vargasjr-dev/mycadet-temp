/**
 * Runs the routes against a real git repository in the test workspace: what
 * matters is how git answers, which a stub would hide.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { ROUTES } from "../runtime/routes/workspace-routes.js";
import { getFileHistory, getFileVersionDiff } from "./file-history.js";
import {
  _resetGitServiceRegistry,
  getWorkspaceGitService,
} from "./git-service.js";

// Captured at module scope: the preload cleans up its env var between suites.
const workspace = process.env.CADET_WORKSPACE_DIR!;

function resetWorkspace(): void {
  _resetGitServiceRegistry();
  rmSync(workspace, { recursive: true, force: true });
  mkdirSync(workspace, { recursive: true });
}

beforeEach(resetWorkspace);
afterAll(resetWorkspace);

function write(path: string, contents: string | Buffer): void {
  const absolute = join(workspace, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents);
}

const read = (path: string) => readFileSync(join(workspace, path), "utf-8");

async function commit(path: string, contents: string | Buffer): Promise<void> {
  write(path, contents);
  await getWorkspaceGitService(workspace).commitChanges(`write ${path}`);
}

async function restore(path: string, version: string): Promise<unknown> {
  const route = ROUTES.find(
    ({ operationId }) => operationId === "workspace_file_restore",
  );
  return route!.handler({ body: { path, version } });
}

describe("file history", () => {
  test("lists a file's own changes, newest first, and marks the current one", async () => {
    await commit("notes.md", "one\n");
    await commit("other.md", "unrelated\n");
    await commit("notes.md", "one\ntwo\nthree\n");

    const { versions, truncated } = await getFileHistory("notes.md");

    expect(
      versions.map(({ added, removed, current }) => ({
        added,
        removed,
        current,
      })),
    ).toEqual([
      { added: 2, removed: 0, current: true },
      { added: 1, removed: 0, current: false },
    ]);
    expect(truncated).toBe(false);
  });

  test("shows no version as current after an edit that is not committed yet", async () => {
    await commit("notes.md", "one\n");
    write("notes.md", "edited\n");

    const { versions } = await getFileHistory("notes.md");
    expect(versions.map(({ current }) => current)).toEqual([false]);
  });

  test("treats wildcard characters in a name as plain text", async () => {
    await commit("a.md", "a\n");
    await commit("[a].md", "brackets\n");

    expect((await getFileHistory("[a].md")).versions).toHaveLength(1);
    expect((await getFileHistory("*.md")).versions).toHaveLength(0);
  });

  test("a directory cannot expose the history or diff of its children", async () => {
    await commit("folder/notes.md", "private");
    const [first] = (await getFileHistory("folder/notes.md")).versions;
    expect((await getFileHistory("folder")).versions).toHaveLength(0);
    expect(await getFileVersionDiff("folder", first!.id)).toBeNull();
  });

  test("reading history does not create a repository", async () => {
    write("notes.md", "one\n");

    expect(await getFileHistory("notes.md")).toEqual({
      versions: [],
      truncated: false,
    });
    expect(existsSync(join(workspace, ".git"))).toBe(false);
  });

  test("returns the diff one version made", async () => {
    await commit("notes.md", "one\n");
    await commit("notes.md", "two\n");
    const [latest] = (await getFileHistory("notes.md")).versions;

    const diff = await getFileVersionDiff("notes.md", latest!.id);
    expect(diff).toContain("-one");
    expect(diff).toContain("+two");
  });
});

describe("restoring a file", () => {
  test("puts the version back and keeps the one it replaced", async () => {
    await commit("notes.md", "first\n");
    await commit("notes.md", "second\n");
    const [second, first] = (await getFileHistory("notes.md")).versions;

    await restore("notes.md", first!.id);
    expect(read("notes.md")).toBe("first\n");

    await restore("notes.md", second!.id);
    expect(read("notes.md")).toBe("second\n");
  });

  test("saves an uncommitted edit first, so it can be restored too", async () => {
    await commit("notes.md", "first\n");
    const [first] = (await getFileHistory("notes.md")).versions;
    write("notes.md", "never committed\n");

    await restore("notes.md", first!.id);

    const { versions } = await getFileHistory("notes.md");
    expect(read("notes.md")).toBe("first\n");
    expect(versions).toHaveLength(3);
    await restore("notes.md", versions[1]!.id);
    expect(read("notes.md")).toBe("never committed\n");
  });

  test("keeps an edit made while the requested version is loading", async () => {
    await commit("notes.md", "first");
    await commit("notes.md", "second");
    const [, first] = (await getFileHistory("notes.md")).versions;
    const git = getWorkspaceGitService(workspace);
    const readBlob = git.readBlob.bind(git);
    const reader = spyOn(git, "readBlob").mockImplementationOnce(async (id) => {
      const bytes = await readBlob(id);
      write("notes.md", "new edit");
      return bytes;
    });
    try {
      await expect(restore("notes.md", first!.id)).rejects.toThrow(
        "nothing was restored",
      );
      expect(read("notes.md")).toBe("new edit");
    } finally {
      reader.mockRestore();
    }
  });

  test("leaves unrelated edits out of both restore commits", async () => {
    await commit("notes.md", "first");
    const [first] = (await getFileHistory("notes.md")).versions;
    write("notes.md", "draft");
    write("other.md", "unrelated");
    await getWorkspaceGitService(workspace).runWithMutex(async (exec) => {
      await exec(["add", "other.md"]);
    });
    await restore("notes.md", first!.id);
    expect(read("notes.md")).toBe("first");
    expect((await getFileHistory("other.md")).versions).toHaveLength(0);
    const { stdout } = await getWorkspaceGitService(workspace).runReadOnlyGit([
      "diff",
      "--cached",
      "--name-only",
    ]);
    expect(stdout.trim()).toBe("other.md");
  });

  test("refuses to overwrite a link or an oversized edit", async () => {
    await commit("notes.md", "first");
    const [first] = (await getFileHistory("notes.md")).versions;
    write("notes.md", Buffer.alloc(300000));
    await expect(restore("notes.md", first!.id)).rejects.toThrow(
      "nothing was restored",
    );
    expect(read("notes.md").length).toBe(300000);
    rmSync(join(workspace, "notes.md"));
    write("other.md", "keep");
    symlinkSync("other.md", join(workspace, "notes.md"));
    await expect(restore("notes.md", first!.id)).rejects.toThrow(
      "nothing was restored",
    );
    expect(read("other.md")).toBe("keep");
  });

  test("brings back binary files byte for byte", async () => {
    const bytes = Buffer.from([0x89, 0x50, 0xff, 0x00, 0xfe, 0x0a, 0x80]);
    await commit("data.bin", bytes);
    await commit("data.bin", Buffer.from([1, 2, 3]));
    const [, original] = (await getFileHistory("data.bin")).versions;
    expect(original).toMatchObject({ added: null, removed: null });

    await restore("data.bin", original!.id);
    expect(readFileSync(join(workspace, "data.bin"))).toEqual(bytes);
  });

  test("brings back a deleted file, but not the deletion", async () => {
    await commit("notes.md", "kept\n");
    rmSync(join(workspace, "notes.md"));
    await getWorkspaceGitService(workspace).commitChanges("delete");
    const [deletion, original] = (await getFileHistory("notes.md")).versions;
    expect(deletion?.deleted).toBe(true);

    expect(restore("notes.md", deletion!.id)).rejects.toThrow(
      "no longer available",
    );
    await restore("notes.md", original!.id);
    expect(read("notes.md")).toBe("kept\n");
  });

  test("changes nothing when the current version cannot be saved", async () => {
    await commit("notes.md", "first\n");
    const [first] = (await getFileHistory("notes.md")).versions;
    rmSync(join(workspace, "notes.md"));
    write(".gitignore", "notes.md\n");
    await getWorkspaceGitService(workspace).commitChanges("ignore notes");
    write("notes.md", "would be lost\n");

    expect(restore("notes.md", first!.id)).rejects.toThrow(
      "nothing was restored",
    );
    expect(read("notes.md")).toBe("would be lost\n");
  });

  test("refuses hidden files, paths outside the workspace, and non-versions", async () => {
    await commit("notes.md", "first\n");
    const [first] = (await getFileHistory("notes.md")).versions;

    for (const path of [".env", "../outside.md", "."]) {
      expect(restore(path, first!.id)).rejects.toThrow("Invalid path");
    }
    for (const version of ["HEAD", "--output=x", ""]) {
      expect(restore("notes.md", version)).rejects.toThrow();
    }
  });

  test("does not restore a link's target as if it were a file", async () => {
    write("target.md", "target\n");
    symlinkSync("target.md", join(workspace, "link.md"));
    await getWorkspaceGitService(workspace).commitChanges("link");
    const [linked] = (await getFileHistory("link.md")).versions;

    expect(restore("link.md", linked!.id)).rejects.toThrow(
      "no longer available",
    );
    expect(read("target.md")).toBe("target\n");
  });
});
