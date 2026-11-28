import { beforeEach, describe, expect, mock, test } from "bun:test";

import { electronMock } from "../test-setup";

const appState = { isPackaged: false };
mock.module("electron", () =>
  electronMock({
    app: {
      get isPackaged() {
        return appState.isPackaged;
      },
      getAppPath: () => "/repo/clients/macos",
    },
  }),
);

// The mac helper's bundle folder name is per-environment, resolved from a
// sidecar file (with a plist-discovery walk as fallback) — see the module
// header. The fallback is the app's own name (getAppName), so pin the env
// the fixtures assume before the import evaluates it.
process.env.CADET_ENVIRONMENT ||= "production";
let helperExecutableName = "Cadet";
let helperBundleName = "Cadet";
mock.module("node:fs", () => ({
  existsSync: () => true,
  readdirSync: () => {
    throw new Error("directory walks are not exercised here");
  },
  readFileSync: (target: unknown) => {
    const targetPath = String(target);
    if (targetPath.endsWith(".cadet-mac-helper.bundle-name")) {
      return helperBundleName;
    }
    return `<plist><dict><key>CFBundleExecutable</key><string>${helperExecutableName}</string></dict></plist>`;
  },
}));

Object.defineProperty(process, "resourcesPath", {
  value: "/mock/resources",
  writable: true,
});

const { getMacHelperAppPath, getMacHelperPath } =
  await import("./native-helper-client");

beforeEach(() => {
  helperExecutableName = "Cadet";
  helperBundleName = "Cadet";
  appState.isPackaged = false;
});

describe("the mac helper path", () => {
  test("resolves dev helper app from app path resources", () => {
    expect(getMacHelperAppPath()).toBe(
      "/repo/clients/macos/resources/Cadet.app",
    );
  });

  test("resolves dev helper from app path resources", () => {
    expect(getMacHelperPath()).toBe(
      "/repo/clients/macos/resources/Cadet.app/Contents/MacOS/Cadet",
    );
  });

  test("resolves packaged helper app from process.resourcesPath", () => {
    appState.isPackaged = true;
    expect(getMacHelperAppPath()).toBe("/mock/resources/bin/Cadet.app");
  });

  test("resolves packaged helper from process.resourcesPath", () => {
    appState.isPackaged = true;
    expect(getMacHelperPath()).toBe(
      "/mock/resources/bin/Cadet.app/Contents/MacOS/Cadet",
    );
  });

  test("resolves the per-environment executable name from CFBundleExecutable", () => {
    helperExecutableName = "Cadet Dev";
    expect(getMacHelperPath()).toBe(
      "/repo/clients/macos/resources/Cadet.app/Contents/MacOS/Cadet Dev",
    );
  });

  test("resolves the per-environment bundle folder name from the sidecar", () => {
    helperBundleName = "Cadet Dev";
    expect(getMacHelperAppPath()).toBe(
      "/repo/clients/macos/resources/Cadet Dev.app",
    );
    expect(getMacHelperPath()).toBe(
      "/repo/clients/macos/resources/Cadet Dev.app/Contents/MacOS/Cadet",
    );
  });

  test("resolves the packaged bundle folder name from the sidecar", () => {
    appState.isPackaged = true;
    helperBundleName = "Cadet Staging";
    expect(getMacHelperAppPath()).toBe("/mock/resources/bin/Cadet Staging.app");
  });
});
