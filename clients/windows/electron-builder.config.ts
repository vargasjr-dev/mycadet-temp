import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import type { Configuration } from "electron-builder";

import { resolveDesktopIdentity } from "@mycadet/electron-desktop/electron-builder";

const targetArch: "x64" | "arm64" =
  process.env.ELECTRON_TARGET_ARCH === "arm64" ||
  (process.env.ELECTRON_TARGET_ARCH !== "x64" && process.arch === "arm64")
    ? "arm64"
    : "x64";
const msbuildPlatform = targetArch === "arm64" ? "ARM64" : "x64";

const { environment, bucketEnv, productName, electronConfig } =
  resolveDesktopIdentity();

const iconEnvironment = ["local", "dev", "staging", "production"].includes(
  environment,
)
  ? environment
  : "production";
const appIcon = `build-resources/icons/${iconEnvironment}/icon.ico`;

const requireEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is required for WINDOWS_SIGNING_PROVIDER=${process.env.WINDOWS_SIGNING_PROVIDER}`,
    );
  }
  return value;
};

// Signing is provider-neutral: the release workflow picks a provider through
// WINDOWS_SIGNING_PROVIDER and electron-builder signs every exe/dll/node in
// the app, the NSIS uninstaller, and the installer. Unset means unsigned
// (local packs and CI smoke).
const resolveSigning = (): Partial<NonNullable<Configuration["win"]>> => {
  const provider = process.env.WINDOWS_SIGNING_PROVIDER;
  const timestampUrl =
    process.env.WINDOWS_SIGNING_TIMESTAMP_URL ||
    "http://timestamp.digicert.com";
  switch (provider || "") {
    case "":
      return {};
    // Certificate and password arrive through electron-builder's own
    // WIN_CSC_LINK (base64 PFX) and WIN_CSC_KEY_PASSWORD.
    case "pfx":
      return {
        signtoolOptions: {
          signingHashAlgorithms: ["sha256"],
          rfc3161TimeStampServer: timestampUrl,
        },
      };
    // Artifact Signing authenticates through the Azure CLI session in CI.
    case "azure-trusted-signing":
      return {
        azureSignOptions: {
          endpoint: requireEnv("AZURE_TRUSTED_SIGNING_ENDPOINT"),
          codeSigningAccountName: requireEnv("AZURE_TRUSTED_SIGNING_ACCOUNT"),
          certificateProfileName: requireEnv("AZURE_TRUSTED_SIGNING_PROFILE"),
          publisherName: requireEnv("WINDOWS_SIGNING_PUBLISHER_NAME"),
          timestampRfc3161: timestampUrl,
        },
      };
    // Any other signing CLI (DigiCert KeyLocker, AzureSignTool, ...): a shell
    // command with a {file} placeholder, run once per file. The publisher
    // name lands in app-update.yml so the updater verifies downloads.
    case "command": {
      const template = requireEnv("WINDOWS_SIGN_COMMAND");
      if (!template.includes("{file}")) {
        throw new Error(
          "WINDOWS_SIGN_COMMAND must contain a {file} placeholder",
        );
      }
      return {
        signtoolOptions: {
          publisherName: requireEnv("WINDOWS_SIGNING_PUBLISHER_NAME"),
          signingHashAlgorithms: ["sha256"],
          sign: async (task) => {
            // electron-builder's declared sign-task type omits the signed
            // file's path even though the runtime task carries it.
            const file =
              "path" in task && typeof task.path === "string"
                ? task.path
                : undefined;
            if (!file) {
              throw new Error(
                "signing task did not carry the path of the file to sign",
              );
            }
            const command = template.replaceAll("{file}", `"${file}"`);
            const result = spawnSync(command, {
              shell: true,
              stdio: "inherit",
              windowsHide: true,
            });
            if (result.status !== 0) {
              throw new Error(
                `WINDOWS_SIGN_COMMAND failed for ${file} (exit ${result.status})`,
              );
            }
          },
        },
      };
    }
    default:
      throw new Error(`Unknown WINDOWS_SIGNING_PROVIDER: ${provider}`);
  }
};

const runBun = (args: string[], label: string) => {
  const result = spawnSync("bun", args, {
    cwd: __dirname,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`${label} failed (exit ${result.status})`);
  }
};

// Enumerates every packaged executable and DLL (and later the installer)
// into dist/signing-manifest-<arch>.json for signature verification.
const enumerateSignableFiles = (args: string[]) =>
  runBun(["scripts/after-pack.ts", ...args], "after-pack enumeration");

const buildElectronEntrypoints = () => {
  if (
    !existsSync(path.join(__dirname, "resources", "app-dist", "index.html"))
  ) {
    throw new Error(
      "resources/app-dist/index.html is missing — run `bun run build:runtime` before packing, else the packaged app cannot serve its renderer over app:// (white screen)",
    );
  }
  return runBun(["run", "build"], "Electron build");
};

const config: Configuration = {
  ...electronConfig,
  toolsets: {
    winCodeSign: "1.1.0",
  },
  publish: {
    provider: "generic",
    // CD publishes latest.yml under the environment's channel name.
    channel: "latest",
    url: `https://storage.googleapis.com/mycadet-${bucketEnv}-releases/win-electron/${targetArch}/`,
  },
  // Only the electron-vite output belongs in app.asar. Without this allowlist
  // electron-builder packs the whole project dir, shipping resources/ (the
  // ~1GB cli-runtime included) a second time inside the asar. Production
  // node_modules are collected from the dependency tree regardless of these
  // patterns.
  files: ["out/main/**", "out/preload/**", "package.json"],
  // Requires the web frontend (resources/web-dist), the CLI runtime
  // (resources/cli-runtime), the native helper (resources/native-helper),
  // and the preview handler (native COM build output) to exist before
  // packing. The assistant web bundle ships once, inside cli-runtime/web-dist.
  extraResources: [
    {
      from: `resources/native-helper/${targetArch}`,
      to: `native-helper/${targetArch}`,
    },
    { from: "resources/tray.ico", to: "tray.ico" },
    { from: appIcon, to: "icon.ico" },
    { from: "resources/cli-runtime", to: "cli-runtime" },
    { from: "resources/app-dist", to: "app-dist" },
    // electron-builder excludes a node_modules directory encountered below a
    // broader file matcher. Use it as the matcher root so the CLI runtime's
    // native packages are included in the installed app.
    {
      from: "resources/cli-runtime/node_modules",
      to: "cli-runtime/node_modules",
    },
    {
      from: `native/Cadet.PreviewHandler/build/${msbuildPlatform}/Release`,
      to: "preview-handler",
      filter: ["Cadet.PreviewHandler.dll", "registration.json"],
    },
  ],
  win: {
    icon: appIcon,
    target: [
      {
        target: "nsis",
        arch: [targetArch],
      },
    ],
    // electron-builder signs only `.exe` by default; the CLI runtime, helper,
    // and preview-handler DLL must carry the same signature.
    signExts: [".exe", ".dll", ".node"],
    ...resolveSigning(),
  },
  nsis: {
    installerIcon: appIcon,
    uninstallerIcon: appIcon,
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    artifactName: "${productName}-Setup-${version}-${arch}.${ext}",
    shortcutName: productName,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    // Session data (userData) survives uninstall; the CLI launcher is
    // removed by scripts/installer.nsh.
    deleteAppDataOnUninstall: false,
    include: "scripts/installer.nsh",
  },
  beforePack: buildElectronEntrypoints,
  afterPack: async (context) => {
    enumerateSignableFiles([
      "--app-out-dir",
      context.appOutDir,
      "--arch",
      targetArch,
    ]);
  },
  // Signing rewrites the binaries, so the manifest hashes are taken again.
  afterSign: async (context) => {
    enumerateSignableFiles([
      "--app-out-dir",
      context.appOutDir,
      "--arch",
      targetArch,
    ]);
  },
  artifactBuildCompleted: async (artifact) => {
    if (artifact.file.endsWith(".exe")) {
      enumerateSignableFiles([
        "--arch",
        targetArch,
        "--installer",
        artifact.file,
      ]);
    }
  },
};

export default config;
