import {
  resolveEnvironmentName,
  type CadetEnvironment,
} from "@mycadet/shared/seeds";

import { getAppName } from "@mycadet/electron-desktop/app-name";

/**
 * The builder config block every desktop shim shares: identical across
 * windows/macos/linux, destructured by each config and spread into its
 * platform-specific export so platform files only carry platform truth.
 */
export type DesktopSharedConfig = {
  appId: string;
  productName: string;
  directories: { output: string };
  protocols: Array<{ name: string; schemes: string[] }>;
  fileAssociations: Array<{ ext: string; name: string }>;
};

/**
 * The one source for the environment-derived identity every desktop
 * builder shim stamps into its config: product name, app id, deep-link
 * schemes, the release bucket name, and the shared config block. More of
 * the three configs moves here over time.
 */
export type DesktopBuilderIdentity = {
  environment: CadetEnvironment;
  bucketEnv: string;
  productName: string;
  appId: string;
  schemes: string[];
  electronConfig: DesktopSharedConfig;
};

export const resolveDesktopIdentity = (): DesktopBuilderIdentity => {
  const environment = resolveEnvironmentName();
  const productName = getAppName();
  const appId =
    environment === "production"
      ? "ai.mycadet.electron"
      : `ai.mycadet.electron-${environment}`;
  const schemes =
    environment === "production" ? ["cadet"] : [`cadet-${environment}`];
  return {
    environment,
    bucketEnv: environment === "production" ? "prod" : environment,
    productName,
    appId,
    schemes,
    electronConfig: {
      appId,
      productName,
      directories: { output: "dist" },
      protocols: [{ name: "Cadet Deep Links", schemes }],
      fileAssociations: [{ ext: "cadet", name: "Cadet Bundle" }],
    },
  };
};
