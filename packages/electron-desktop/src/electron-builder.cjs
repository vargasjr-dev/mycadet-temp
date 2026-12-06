"use strict";

// The one source for the environment-derived identity every desktop
// builder shim stamps into its config: product name, app id, deep-link
// schemes, and the release bucket name. Centralized first; more of the
// three configs moves here over time.
const resolveDesktopIdentity = () => {
  const environment = process.env.CADET_ENVIRONMENT || "local";
  return {
    environment,
    bucketEnv:
      environment === "production" ? "prod" : environment,
    productName:
      environment === "production"
        ? "Cadet"
        : `Cadet ${environment.charAt(0).toUpperCase() + environment.slice(1)}`,
    appId:
      environment === "production"
        ? "ai.mycadet.electron"
        : `ai.mycadet.electron-${environment}`,
    schemes:
      environment === "production" ? ["cadet"] : [`cadet-${environment}`],
  };
};

module.exports = { resolveDesktopIdentity };
