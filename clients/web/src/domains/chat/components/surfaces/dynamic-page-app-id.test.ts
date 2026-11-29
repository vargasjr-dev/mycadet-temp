import { describe, expect, test } from "bun:test";

import type { Surface } from "@/domains/chat/types/types";

import { readDynamicPageAppId } from "@/domains/chat/transcript/response-artifacts";

function surface(data: Record<string, unknown>): Surface {
  return {
    surfaceId: "surface-123",
    surfaceType: "dynamic_page",
    data,
  };
}

describe("readDynamicPageAppId", () => {
  test("returns the app id from dynamic page data", () => {
    expect(readDynamicPageAppId(surface({ appId: "app-123" }))).toBe("app-123");
  });

  test("returns the app id from snake_case dynamic page data", () => {
    expect(readDynamicPageAppId(surface({ app_id: "app-123" }))).toBe(
      "app-123",
    );
  });

  test("prefers camelCase app id over snake_case app id", () => {
    expect(
      readDynamicPageAppId(surface({ appId: "app-123", app_id: "app-456" })),
    ).toBe("app-123");
  });

  test("trims surrounding whitespace", () => {
    expect(readDynamicPageAppId(surface({ appId: "  app-123  " }))).toBe(
      "app-123",
    );
  });

  test("falls back to snake_case app id when camelCase app id is blank", () => {
    expect(
      readDynamicPageAppId(surface({ appId: "  ", app_id: "app-123" })),
    ).toBe("app-123");
  });

  test("returns null when no app id is present", () => {
    expect(readDynamicPageAppId(surface({}))).toBeNull();
  });

  test("does not fall back to the surface id", () => {
    expect(
      readDynamicPageAppId(surface({ preview: { title: "Calculator" } })),
    ).toBeNull();
  });

  test("returns null for non-string or empty app ids", () => {
    expect(readDynamicPageAppId(surface({ appId: 123 }))).toBeNull();
    expect(readDynamicPageAppId(surface({ appId: "   " }))).toBeNull();
    expect(readDynamicPageAppId(surface({ app_id: 123 }))).toBeNull();
    expect(readDynamicPageAppId(surface({ app_id: "   " }))).toBeNull();
  });
});
