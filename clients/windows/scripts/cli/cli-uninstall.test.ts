import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  resolveCliLauncherPaths,
  type RegistryRunner,
  uninstallCliLauncher,
} from "./cli-launcher";

const tempDirs: string[] = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "Cadet Example User 用户 "));
  tempDirs.push(dir);
  return dir;
};

const registry = (initialUserPath = "C:\\Windows\\System32") => {
  let userPath = initialUserPath;
  let broadcastCount = 0;
  const run: RegistryRunner = (command, args) => {
    if (command === "powershell.exe") {
      broadcastCount += 1;
      return "";
    }
    if (args[0] === "QUERY") {
      return `    Path    REG_EXPAND_SZ    ${userPath}\r\n`;
    }
    userPath = args[args.indexOf("/d") + 1];
    return "";
  };
  return {
    broadcasts: () => broadcastCount,
    run,
    value: () => userPath,
  };
};

interface OwnedLauncherSetup {
  paths: ReturnType<typeof resolveCliLauncherPaths>;
  source: string;
}

/** Stage an installed, currently-owned launcher without the install flow. */
const writeOwnedLauncher = (
  root: string,
  ownerId?: string,
): OwnedLauncherSetup => {
  const paths = resolveCliLauncherPaths(path.join(root, "Local App Data"));
  const source = path.join(root, "resources", "cli-runtime");
  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(paths.executable, "cadet launcher", "utf8");
  writeFileSync(
    paths.ownership,
    JSON.stringify({
      launcherVersion: 1,
      ownerId,
      sourcePath: source,
      version: "1.0.0",
    }),
    "utf8",
  );
  return { paths, source };
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("removes a launcher with legacy ownership metadata", () => {
  const root = makeTempDir();
  const paths = resolveCliLauncherPaths(path.join(root, "Local App Data"));
  const source = path.join(root, "runtime");
  const userRegistry = registry(paths.binDir);
  const legacyBun = path.join(paths.binDir, "bun.exe");
  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(paths.executable, "legacy cadet", "utf8");
  writeFileSync(legacyBun, "legacy bun", "utf8");
  writeFileSync(
    paths.ownership,
    JSON.stringify({ sourcePath: source, version: "1.0.0" }),
    "utf8",
  );

  expect(
    uninstallCliLauncher(paths, userRegistry.run, path.join(root, "resources")),
  ).toBe("removed");
  expect(existsSync(paths.executable)).toBeFalse();
  expect(existsSync(legacyBun)).toBeFalse();
  expect(existsSync(paths.ownership)).toBeFalse();
  expect(userRegistry.value().split(";")).not.toContain(paths.binDir);
});

test("requires an owner ID for current launcher metadata", () => {
  const root = makeTempDir();
  const { paths } = writeOwnedLauncher(root);
  const userRegistry = registry(paths.binDir);

  expect(
    uninstallCliLauncher(paths, userRegistry.run, path.join(root, "resources")),
  ).toBe("not-owned");
  expect(existsSync(paths.executable)).toBeTrue();
  expect(existsSync(paths.ownership)).toBeTrue();
  expect(userRegistry.value().split(";")).toContain(paths.binDir);
});

test("skips missing and foreign launchers during uninstall", () => {
  const root = makeTempDir();
  const paths = resolveCliLauncherPaths(path.join(root, "Local App Data"));
  const failRegistry: RegistryRunner = () => {
    throw new Error("registry should not be read");
  };

  expect(uninstallCliLauncher(paths, failRegistry)).toBe("not-owned");

  mkdirSync(paths.binDir, { recursive: true });
  writeFileSync(paths.executable, "foreign", "utf8");
  expect(uninstallCliLauncher(paths, failRegistry)).toBe("not-owned");
  expect(readFileSync(paths.executable, "utf8")).toBe("foreign");
});

test("restores owned entries when uninstall cannot update PATH", () => {
  const root = makeTempDir();
  const resources = path.join(root, "resources");
  const { paths } = writeOwnedLauncher(root, resources);
  const userRegistry = registry(paths.binDir);
  const failingRegistry: RegistryRunner = (_command, args) => {
    if (args[0] === "QUERY") {
      return `    Path    REG_EXPAND_SZ    ${userRegistry.value()}\r\n`;
    }
    throw new Error("registry unavailable");
  };

  expect(() => uninstallCliLauncher(paths, failingRegistry, resources)).toThrow(
    "registry unavailable",
  );
  expect(existsSync(paths.executable)).toBeTrue();
  expect(existsSync(paths.ownership)).toBeTrue();
  expect(userRegistry.value().split(";")).toContain(paths.binDir);
});

test("retries cleanup of a staged launcher", () => {
  const root = makeTempDir();
  const { paths } = writeOwnedLauncher(root);
  const stagedLauncher = path.join(paths.binDir, ".cadet.cmd.uninstalling");
  renameSync(paths.executable, stagedLauncher);
  const retryRegistry = registry();

  expect(uninstallCliLauncher(paths, retryRegistry.run)).toBe("removed");
  expect(existsSync(stagedLauncher)).toBeFalse();
  expect(existsSync(paths.ownership)).toBeFalse();
  expect(retryRegistry.broadcasts()).toBe(0);
  expect(retryRegistry.value().split(";")).not.toContain(paths.binDir);
});
