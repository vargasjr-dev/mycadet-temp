import type { Configuration } from "electron-builder";

import { resolveDesktopIdentity } from "@mycadet/electron-desktop/electron-builder";

const targetArch: "x64" | "arm64" =
  process.env.ELECTRON_TARGET_ARCH === "arm64" ||
  (process.env.ELECTRON_TARGET_ARCH !== "x64" && process.arch === "arm64")
    ? "arm64"
    : "x64";

const { bucketEnv, electronConfig } = resolveDesktopIdentity();

const config: Configuration = {
  ...electronConfig,
  publish: {
    provider: "generic",
    url: `https://storage.googleapis.com/mycadet-${bucketEnv}-releases/linux-electron/${targetArch}/`,
  },
  extraResources: [
    { from: "resources/bun", to: "bun" },
    { from: "resources/web-dist", to: "web-dist" },
    { from: "resources/app-dist", to: "app-dist" },
    { from: "resources/cli-lockfile", to: "cli-lockfile" },
    { from: "build/icon.png", to: "icon.png" },
  ],
  afterPack: "./scripts/afterPack.cjs",
  linux: {
    icon: "build/icon.png",
    category: "Utility",
    target: [
      {
        target: "AppImage",
        arch: [targetArch],
      },
    ],
    maintainer: "Cadet AI",
    vendor: "Cadet AI",
    executableName: "cadet-linux",
  },
};

export default config;
