import { describe, expect, test } from "bun:test";

import { profile, useVisionFixture } from "../__tests__/vision-fixture.js";

const fixture = useVisionFixture();

const { findVisionProfile } = await import("./vision-caption.js");

describe("findVisionProfile", () => {
  test("returns the first enabled vision-capable profile", () => {
    expect(findVisionProfile()).toBe("vision-profile");
  });

  test("skips disabled vision profiles", () => {
    fixture.configure({
      profiles: [
        profile("text-only", { label: "Text", isActive: true }),
        profile("vision-profile", { label: "Vision", isDisabled: true }),
      ],
    });
    expect(findVisionProfile()).toBeNull();
  });

  test("returns null when no profiles support vision", () => {
    fixture.configure({ visionProfiles: new Set<string>() });
    expect(findVisionProfile()).toBeNull();
  });
});
