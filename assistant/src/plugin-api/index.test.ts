import { describe, expect, test } from "bun:test";

import {
  addMessage,
  persistSystemCard,
  resolveOauthCallbackUrl,
} from "./index.js";
test("plugin-api exports conversation writers", () => {
  expect(typeof persistSystemCard).toBe("function");
  expect(typeof addMessage).toBe("function");
});
describe("plugin-api OAuth callback export", () => {
  test("is exported from the plugin-api surface", () => {
    expect(typeof resolveOauthCallbackUrl).toEqual("function");
  });

  test("takes no arguments, so a plugin cannot vary the URI", () => {
    // The value a Client ID Metadata Document publishes and the value the
    // host later authorizes with have to be the same string.
    expect(resolveOauthCallbackUrl.length).toEqual(0);
  });
});
