/**
 * `getConfiguredProvider` is part of the public `@mycadet/plugin-api` runtime
 * surface, so a user-installable plugin can run inference through the
 * workspace's configured profiles/credentials (cloud-proxy or BYOK) without
 * supplying its own API key.
 */
import { describe, expect, test } from "bun:test";

import * as pluginApi from "./plugin-api/index.js";

describe("plugin-api provider access", () => {
  test("getConfiguredProvider is exported as a runtime value", () => {
    expect(typeof pluginApi.getConfiguredProvider).toBe("function");
  });

  test("getEffectiveContextWindow is an exported runtime value", () => {
    expect(typeof pluginApi.getEffectiveContextWindow).toBe("function");
  });
});
